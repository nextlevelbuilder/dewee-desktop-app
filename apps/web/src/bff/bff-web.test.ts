import { SignInFailure, WorkspaceSwitchIncomplete, WorkspaceSwitchRefused } from "@dewee/app-core";
import { classifyError, clientReasonOf, KEPT_FEATURE_IDS, NoAnswerError, RpcError, relayCodeOf, sourceProblem } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { BffClient, parseSessionInfo, toRpcError } from "./bff-client";
import { type BffParts, probeBff } from "./bff-runtime";
import { type BffAdapterOptions, BffSignInAdapter, openWorkspaces } from "./bff-sign-in-adapter";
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
  signal?: AbortSignal | null;
}

type Handler = (call: Call) => Response | Promise<Response>;

/** A same-origin BFF stand-in: answers by "METHOD path" and records every call. */
function fakeBff(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const method = init?.method ?? "GET";
    const call = {
      method,
      path,
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      signal: init?.signal,
    };
    calls.push(call);
    // An explicit `fresh` read reaches the same route; tests that care look at `calls`.
    const handler = routes[`${method} ${path}`] ?? routes[`${method} ${path.replace(/\?fresh=1$/, "")}`];
    return handler ? handler(call) : Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  };
  return { fetch, calls };
}

/** The server's capability read with chat on and nothing else reported. */
const CHAT_ON = { contract_version: "2026-12-02", features: { chat: { state: "on" } } };

const nav = () => ({ assign: vi.fn<(url: string) => void>(), returnPath: () => "/chat?x=1", reload: vi.fn<() => void>() });

const workspaces = () =>
  Response.json({
    workspaces: [
      { id: "ws_0", name: "Old", status: "suspended" },
      { id: "ws_1", name: "Acme", status: "active" },
    ],
  });

async function boot(routes: Record<string, Handler>, opts: BffAdapterOptions = {}) {
  const bff = fakeBff({
    "GET /bff/session": () => Response.json(SESSION),
    "GET /bff/api/workspaces": workspaces,
    "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json(CHAT_ON),
    ...routes,
  });
  const n = nav();
  // Requests here are automatic unless a test says otherwise (Node has no user activation).
  const probe = await probeBff({ fetch: bff.fetch, nav: n, timeoutMs: 2_500, ...opts });
  if (probe.status !== "ready") throw new Error(`BFF probe: ${probe.status}`);
  const parts: BffParts = probe.bff;
  return { bff, nav: n, parts };
}

describe("capability gating", () => {
  it("offers no sign-in when the BFF reports it unavailable or is missing", async () => {
    for (const fetch of [
      fakeBff({ "GET /bff/session": () => Response.json({ signIn: "unavailable", reason: "disabled" }) }).fetch,
      fakeBff({}).fetch,
      fakeBff({ "GET /bff/session": () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) }).fetch,
    ]) {
      expect(await probeBff({ fetch, nav: nav(), timeoutMs: 2_500 })).toEqual({ status: "unavailable", appViewOrigin: null });
    }
  });

  it("tells an unreachable BFF (offline, timeout, server error, edge refusal) apart from a missing one", async () => {
    const offline = (async () => {
      throw new TypeError("offline");
    }) as typeof globalThis.fetch;
    const hanging = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      )) as typeof globalThis.fetch;
    const status = (code: number) => fakeBff({ "GET /bff/session": () => Response.json({ error: { code: "x" } }, { status: code }) }).fetch;
    for (const fetch of [offline, hanging, status(503), status(500), status(403)]) {
      expect(await probeBff({ fetch, nav: nav(), timeoutMs: 20 })).toEqual({ status: "unreachable" });
    }
  });

  it("reads a session answer that breaks off or stalls midway as unreachable, never as no sign-in", async () => {
    const json = { headers: { "content-type": "application/json" } };
    const head = new TextEncoder().encode('{"signIn":"avail');
    const dropped = fakeBff({
      "GET /bff/session": () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(head);
              c.error(new TypeError("network error"));
            },
          }),
          json,
        ),
    }).fetch;
    const stalled = fakeBff({
      "GET /bff/session": ({ signal }) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(head);
              signal?.addEventListener("abort", () => c.error(signal.reason));
            },
          }),
          json,
        ),
    }).fetch;
    const cut = fakeBff({ "GET /bff/session": () => new Response(head, json) }).fetch;
    for (const fetch of [dropped, stalled, cut]) {
      expect(await probeBff({ fetch, nav: nav(), timeoutMs: 20 })).toEqual({ status: "unreachable" });
    }
  });

  it("reads a throttled session check as busy, with the wait it asked for", async () => {
    const answer = (res: () => Response) => fakeBff({ "GET /bff/session": res }).fetch;
    const cases: Array<[typeof globalThis.fetch, number | undefined]> = [
      // The BFF's own throttle: JSON body and header agree.
      [
        answer(() =>
          Response.json(
            { error: { code: "rate_limited", message: "Too many requests.", retry_after_seconds: 60 } },
            { status: 429, headers: { "retry-after": "60" } },
          ),
        ),
        60_000,
      ],
      // An edge throttle without the BFF's body: the header is used.
      [answer(() => new Response("slow down", { status: 429, headers: { "retry-after": "30" } })), 30_000],
      // No usable wait: busy, and the boot sequence picks its own interval.
      [answer(() => new Response(null, { status: 429 })), undefined],
      [answer(() => new Response(null, { status: 429, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } })), undefined],
    ];
    for (const [fetch, retryAfterMs] of cases) {
      expect(await probeBff({ fetch, nav: nav(), timeoutMs: 2_500 })).toEqual(
        retryAfterMs === undefined ? { status: "busy" } : { status: "busy", retryAfterMs },
      );
    }
  });

  it("never reads a malformed session as signed in", () => {
    expect(parseSessionInfo({ ...SESSION, csrfToken: undefined }).session).toBeNull();
    expect(parseSessionInfo({ ...SESSION, issuer: "javascript:alert(1)" }).signIn).toBe("unavailable");
    expect(parseSessionInfo(null).signIn).toBe("unavailable");
  });

  it("passes on where the deployment serves mini-app views, and nothing that is not a string", async () => {
    const sandbox = "https://apps-sandbox.chat.example";
    expect(parseSessionInfo(SESSION).appViewOrigin).toBeNull();
    expect(parseSessionInfo({ ...SESSION, appViewOrigin: sandbox }).appViewOrigin).toBe(sandbox);
    for (const appViewOrigin of [null, "", 42, { origin: sandbox }])
      expect(parseSessionInfo({ ...SESSION, appViewOrigin }).appViewOrigin).toBeNull();
    const probe = (body: unknown) =>
      probeBff({
        fetch: fakeBff({ "GET /bff/session": () => Response.json(body), "GET /bff/api/workspaces": workspaces }).fetch,
        nav: nav(),
        timeoutMs: 2_500,
      });
    // Signed in: unchanged, and the origin comes along.
    const ready = await probe({ ...SESSION, appViewOrigin: sandbox });
    expect([ready.status, ready.status === "ready" && ready.appViewOrigin]).toEqual(["ready", sandbox]);
    const plain = await probe(SESSION);
    expect([plain.status, plain.status === "ready" && plain.appViewOrigin]).toEqual(["ready", null]);
    // No sign-in offered (the signed-out or demo start-up): the origin still comes along.
    expect(await probe({ signIn: "unavailable", reason: "disabled", appViewOrigin: sandbox })).toEqual({
      status: "unavailable",
      appViewOrigin: sandbox,
    });
    // The Worker sends none while the setting is unset or unusable, and a missing BFF none at all.
    expect(await probe({ signIn: "unavailable", reason: "disabled", appViewOrigin: null })).toEqual({
      status: "unavailable",
      appViewOrigin: null,
    });
    expect(await probeBff({ fetch: fakeBff({}).fetch, nav: nav(), timeoutMs: 2_500 })).toEqual({
      status: "unavailable",
      appViewOrigin: null,
    });
  });

  it("restores a signed-in session with the first open workspace and live chat capabilities only", async () => {
    const { parts } = await boot({});
    const session = parts.adapter.getSession();
    expect(session.status).toBe("signed-in");
    if (session.status !== "signed-in") return;
    expect(session.account.user.name).toBe("An");
    expect(session.account.workspace).toEqual({ id: "ws_1", name: "Acme" });
    expect(session.account.where).toBe("issuer.example");
    // The issuer `/bff/session` names, exactly: the one origin an agent's file link may take its token to.
    expect(session.account.origin).toBe(ISSUER);
    expect(parts.parts.transport.state()).toBe("connected");
    // Nothing is on until the workspace's capability read answers.
    expect(parts.parts.capabilities.reason?.("chat")).toBe("pending");
    await vi.waitFor(() => expect(parts.parts.capabilities.get("chat")).toBe("live"));
    expect(parts.parts.capabilities.get("approvals")).toBe("gated");
    for (const id of KEPT_FEATURE_IDS) expect(parts.parts.capabilities.get(id), id).toBe("gated");
    // The run status read needs its own entry; the chat group alone leaves it off.
    expect(parts.parts.capabilities.get("run-status")).toBe("gated");
    expect(openWorkspaces({ workspaces: [{ id: "x", status: "suspended" }] })).toEqual([]);
  });
});

describe("sign-in adapter", () => {
  it("passes on the console origin the server named, and only a well-formed one", async () => {
    for (const [named, expected] of [
      ["https://console.example", "https://console.example"],
      [null, undefined],
      [undefined, undefined],
      ["http://console.example", undefined],
      ["https://console.example/app", undefined],
    ]) {
      const session = { ...SESSION.session, consoleOrigin: named };
      const { parts } = await boot({ "GET /bff/session": () => Response.json({ ...SESSION, session }) });
      const now = parts.adapter.getSession();
      expect(now.status === "signed-in" && now.account.consoleOrigin, String(named)).toBe(expected);
      expect(now.status === "signed-in" && now.account.origin).toBe(ISSUER);
    }
  });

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

  it.each([
    ["on", true],
    ["scope_required", true],
    ["forbidden", false],
    ["unsupported", false],
  ])("asks a new sign-in for workspace controls only when this server's own read proved it: %s", async (state, asked) => {
    const { parts, nav: n } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () =>
        Response.json({ features: { chat: { state: "on" }, work: { state: "on", children: { task_stop: { state } } } } }),
    });
    await vi.waitFor(() => expect(parts.parts.capabilities.get("tasks")).toBe("live"));
    const server = await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    void parts.adapter.begin(server, { signal: new AbortController().signal, onWaiting: () => {} });
    expect(n.assign).toHaveBeenCalledWith(`/bff/auth/login?return_to=%2Fchat%3Fx%3D1${asked ? "&controls=1" : ""}`);
  });

  it("refuses a self-hosted server this BFF is not configured for, and says it signs in only to its own", async () => {
    const { parts } = await boot({});
    expect(parts.adapter.servers).toBe("own");
    await expect(parts.adapter.discover("https://other.example", "self-hosted", new AbortController().signal)).rejects.toBeInstanceOf(
      SignInFailure,
    );
  });

  it("names the server it signs in to as the BFF reports it: self-hosted, Dewee Cloud, or Dewee Cloud when unsaid", async () => {
    const self = await boot({ "GET /bff/session": () => Response.json({ ...SESSION, issuerKind: "self-hosted" }) });
    expect(self.parts.adapter.ownServer).toEqual({ origin: ISSUER, host: "issuer.example", kind: "self-hosted" });
    const cloud = await boot({ "GET /bff/session": () => Response.json({ ...SESSION, issuerKind: "cloud" }) });
    expect(cloud.parts.adapter.ownServer.kind).toBe("cloud");
    // An older BFF does not say, and anything unknown reads the same: today's Dewee Cloud copy.
    for (const issuerKind of [undefined, "other", 1]) expect(parseSessionInfo({ ...SESSION, issuerKind }).issuerKind).toBe("cloud");
    expect((await boot({})).parts.adapter.ownServer).toEqual({ origin: ISSUER, host: "issuer.example", kind: "cloud" });
  });

  it("signs out with the CSRF token, then reports signed out after the transport dropped the session", async () => {
    const { parts, bff } = await boot({ "POST /bff/auth/logout": () => Response.json({ signedOut: true, revoked: true }) });
    const order: string[] = [];
    parts.parts.transport.onState((s) => order.push(`transport:${s}`));
    parts.adapter.subscribe(() => order.push(`session:${parts.adapter.getSession().status}`));
    await parts.adapter.signOut("u_1", new AbortController().signal);
    const logout = bff.calls.find((c) => c.path === "/bff/auth/logout")!;
    expect(logout.headers.get("x-dewee-csrf")).toBe(CSRF);
    expect(logout.headers.get("x-dewee-account")).toBe("u_1");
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

describe("a page whose account another tab replaced", () => {
  const A = { id: "u_1", email: "an@example.com", displayName: "An", csrf: CSRF };
  const B = { id: "u_2", email: "binh@example.com", displayName: "Bình", csrf: "b".repeat(43) };
  const STREAM = "POST /bff/api/workspaces/ws_1/chat/stream";
  const SEND = { agentId: "super-agent", sessionKey: "k", message: "A's unsent work" };

  /**
   * A stand-in for the BFF with one session per browser, checked the way the Worker checks
   * it: a state-changing request must name the session's account (else 409 `account_changed`)
   * before its CSRF token is compared, and every relay answer names the session's account.
   * `upstream` records what passed those checks.
   */
  function switchableBff(other = B) {
    let current = A;
    const upstream: Call[] = [];
    const named = (res: Response) => {
      const out = new Response(res.body, res);
      out.headers.set("x-dewee-account", encodeURIComponent(current.id));
      return out;
    };
    const relay =
      (answer: () => Response): Handler =>
      (call) => {
        if (call.method === "POST") {
          if (call.headers.get("x-dewee-account") !== encodeURIComponent(current.id))
            return Response.json({ error: { code: "account_changed", message: "Another account." } }, { status: 409 });
          if (call.headers.get("x-dewee-csrf") !== current.csrf)
            return Response.json({ error: { code: "csrf_failed", message: "Refused." } }, { status: 403 });
        }
        upstream.push(call);
        return named(answer());
      };
    const routes: Record<string, Handler> = {
      "GET /bff/session": () =>
        Response.json({
          ...SESSION,
          session: {
            user: { id: current.id, email: current.email, displayName: current.displayName },
            expiresAt: SESSION.session.expiresAt,
          },
          csrfToken: current.csrf,
        }),
      "GET /bff/api/workspaces": relay(workspaces),
      "GET /bff/api/workspaces/ws_1/agents": relay(() => Response.json({ agents: [{ key: "secret-agent-of-b", name: "B's agent" }] })),
      [STREAM]: relay(
        () => new Response('event: chat.started\ndata: {"run_id":"r1"}\n\n', { headers: { "content-type": "text/event-stream" } }),
      ),
      "POST /bff/auth/logout": relay(() => Response.json({ signedOut: true, revoked: true })),
    };
    return {
      routes,
      upstream,
      switchToB: () => {
        current = other;
      },
    };
  }

  const sends = (calls: Call[]) => calls.filter((c) => `${c.method} ${c.path}` === STREAM);

  it("never sends once a session read shows the other account, and never takes that account's CSRF token", async () => {
    const server = switchableBff();
    const { parts, bff } = await boot(server.routes);
    server.switchToB();
    // The page reads the session again (as going through sign-in does) and gets B's token offered.
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", from: { id: A.id }, to: "Bình" });

    const err = await parts.parts.transport.request("chat.send", SEND).catch((e: unknown) => e);
    expect((err as RpcError).code).toBe("ACCOUNT_CHANGED");
    expect(sends(bff.calls)).toEqual([]);
    expect(bff.calls.some((c) => c.headers.get("x-dewee-csrf") === B.csrf)).toBe(false);
    // The page never switches to B, so nothing of A is carried into B's session.
    const session = parts.adapter.getSession();
    expect(session.status === "signed-in" && session.account.id).toBe(A.id);
    expect(parts.parts.transport.state()).toBe("connected");
  });

  it("stops after the BFF refuses a send for the other account, and nothing reaches upstream", async () => {
    const server = switchableBff();
    const { parts, bff } = await boot(server.routes);
    const changed = vi.fn();
    parts.adapter.onStopped(changed);
    server.switchToB();

    const err = await parts.parts.transport.request("chat.send", SEND).catch((e: unknown) => e);
    expect((err as RpcError).code).toBe("ACCOUNT_CHANGED");
    expect(classifyError(err)).toMatchObject({ kind: "unknown", code: "ACCOUNT_CHANGED" });
    expect(sends(bff.calls)[0]?.headers.get("x-dewee-account")).toBe(A.id);
    expect(sends(server.upstream)).toEqual([]);
    await vi.waitFor(() => expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", from: { id: A.id }, to: "Bình" }));
    expect(changed).toHaveBeenCalledOnce();

    // The next send is not even made.
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("chat.send", SEND)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(bff.calls.length).toBe(before);
    expect(parts.adapter.getSession()).toMatchObject({ status: "signed-in", account: { id: A.id } });
  });

  it("discards a read that comes back for the other account", async () => {
    const server = switchableBff();
    const { parts, bff } = await boot(server.routes);
    server.switchToB();
    const result = await parts.parts.transport.request("agents.list").then(
      (data) => ({ data }),
      (error: unknown) => ({ error }),
    );
    expect(result).toEqual({ error: expect.objectContaining({ code: "ACCOUNT_CHANGED" }) });
    expect(clientReasonOf((result as { error?: unknown }).error)).toBe("account-changed");
    expect(JSON.stringify(result)).not.toContain("secret-agent-of-b");
    await vi.waitFor(() => expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" }));
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("agents.list")).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(bff.calls.length).toBe(before);
  });

  it.each([403, 404, 409, 500])("discards an error answer (%i) that comes back for the other account", async (status) => {
    const server = switchableBff();
    const { parts, bff } = await boot({
      ...server.routes,
      "GET /bff/api/workspaces/ws_1/agents": (call) => {
        const named = server.routes["GET /bff/api/workspaces/ws_1/agents"]!(call) as Response;
        const error = Response.json({ error: { code: "forbidden", message: "Bình's workspace error" } }, { status });
        error.headers.set("x-dewee-account", named.headers.get("x-dewee-account") ?? "");
        return error;
      },
    });
    server.switchToB();
    const err = await parts.parts.transport.request("agents.list").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect((err as RpcError).message).not.toContain("Bình");
    await vi.waitFor(() => expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", from: { id: A.id }, to: "Bình" }));
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("agents.list")).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(bff.calls.length).toBe(before);
  });

  it("names its account when it reads the session, so the BFF never refreshes the other account for it", async () => {
    const server = switchableBff();
    const { parts, bff } = await boot(server.routes);
    const first = bff.calls.find((c) => c.path === "/bff/session")!;
    // Start-up reads the session before it knows any account.
    expect(first.headers.get("x-dewee-account")).toBeNull();
    server.switchToB();
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    expect(
      bff.calls
        .filter((c) => c.path === "/bff/session")
        .at(-1)
        ?.headers.get("x-dewee-account"),
    ).toBe(A.id);
  });

  it("asks to reload, and keeps the page's account, when the BFF says the page is out of date", async () => {
    const { parts, nav: n } = await boot({
      [STREAM]: () => Response.json({ error: { code: "client_outdated", message: "Dewee Chat was updated." } }, { status: 409 }),
    });
    const err = await parts.parts.transport.request("chat.send", SEND).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "CLIENT_OUTDATED" });
    expect(classifyError(err).retryable).toBe(false);
    expect(parts.adapter.stopped()).toEqual({ reason: "client-outdated" });
    expect(parts.adapter.getSession()).toMatchObject({ status: "signed-in", account: { id: A.id } });
    parts.adapter.reloadPage();
    expect(n.reload).toHaveBeenCalledOnce();
  });

  it("lets an account change replace an out-of-date notice", async () => {
    const server = switchableBff();
    const { parts } = await boot({
      ...server.routes,
      [STREAM]: () => Response.json({ error: { code: "client_outdated", message: "" } }, { status: 409 }),
    });
    await parts.parts.transport.request("chat.send", SEND).catch(() => undefined);
    expect(parts.adapter.stopped()).toEqual({ reason: "client-outdated" });
    server.switchToB();
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" });
  });

  it("never signs the other account out from the stale page", async () => {
    const server = switchableBff();
    const { parts } = await boot(server.routes);
    server.switchToB();
    await expect(parts.adapter.signOut(A.id, new AbortController().signal)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(server.upstream.filter((c) => c.path === "/bff/auth/logout")).toEqual([]);
  });

  it("continues as the account now signed in by starting the app again from home", async () => {
    const server = switchableBff();
    const { parts, nav: n } = await boot(server.routes);
    server.switchToB();
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    parts.adapter.continueAsSignedInAccount();
    expect(n.assign).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("names the other account by email when it has no display name", async () => {
    const server = switchableBff({ ...B, displayName: "" });
    const { parts } = await boot(server.routes);
    server.switchToB();
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", to: B.email });
  });

  it("still stops, without a name, when the session cannot be read after a refusal", async () => {
    const server = switchableBff();
    let failing = false;
    const readSession = server.routes["GET /bff/session"]!;
    const { parts, bff } = await boot({
      ...server.routes,
      "GET /bff/session": (c) => (failing ? Response.json({ error: { code: "internal" } }, { status: 500 }) : readSession(c)),
    });
    server.switchToB();
    failing = true;
    await expect(parts.parts.transport.request("chat.send", SEND)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await vi.waitFor(() => expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed", from: { id: A.id }, to: null }));
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("chat.send", SEND)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(bff.calls.length).toBe(before);
  });

  it("stops reading an open answer once the account changed, and delivers nothing more from it", async () => {
    const server = switchableBff();
    const encoder = new TextEncoder();
    let push: (frame: string) => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (frame) => c.enqueue(encoder.encode(frame));
      },
    });
    const { parts, bff } = await boot({
      ...server.routes,
      [STREAM]: () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    const events: { type: string }[] = [];
    parts.parts.transport.subscribe("agent", (e) => events.push(e as { type: string }));
    push('event: chat.started\ndata: {"run_id":"r1"}\n\n');
    await parts.parts.transport.request("chat.send", SEND);
    push('event: message.delta\ndata: {"delta":"for An"}\n\n');
    await vi.waitFor(() => expect(events.map((e) => e.type)).toEqual(["run.started", "chunk"]));

    server.switchToB();
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    expect(parts.adapter.stopped()).toMatchObject({ reason: "account-changed" });
    expect(sends(bff.calls)[0]?.signal?.aborted).toBe(true);

    // This stand-in keeps the body open after the abort: the page must still deliver nothing more.
    push('event: message.delta\ndata: {"delta":"after the change"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.map((e) => e.type)).toEqual(["run.started", "chunk"]);
  });

  it("discards an answer for this page's account that arrives after the page learned the account changed", async () => {
    const server = switchableBff();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { parts, bff } = await boot({
      ...server.routes,
      "GET /bff/api/workspaces/ws_1/agents": async () => {
        await held;
        // Served before the switch, so it names this page's account.
        const res = Response.json({ agents: [{ key: "late", name: "Late agent" }] });
        res.headers.set("x-dewee-account", A.id);
        return res;
      },
    });
    const late = parts.parts.transport.request("agents.list").then(
      (data) => ({ data }),
      (error: unknown) => ({ error }),
    );
    await vi.waitFor(() => expect(bff.calls.some((c) => c.path.endsWith("/agents"))).toBe(true));
    server.switchToB();
    await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    release();
    const result = await late;
    expect(result).toEqual({ error: expect.objectContaining({ code: "ACCOUNT_CHANGED" }) });
    expect(JSON.stringify(result)).not.toContain("Late agent");
  });

  it("goes on with its own account when the session is this page's again by the time it is read", async () => {
    const renewed = "n".repeat(43);
    let refusing = true;
    let csrf = CSRF;
    const { parts, bff } = await boot({
      "GET /bff/session": () => Response.json({ ...SESSION, csrfToken: csrf }),
      [STREAM]: (call) => {
        if (refusing) return Response.json({ error: { code: "account_changed", message: "Another account." } }, { status: 409 });
        if (call.headers.get("x-dewee-csrf") !== renewed) return Response.json({ error: { code: "csrf_failed" } }, { status: 403 });
        return new Response('event: chat.started\ndata: {"run_id":"r1"}\n\n', { headers: { "content-type": "text/event-stream" } });
      },
    });
    // Another tab signed the other account out and this one back in, with a new session.
    csrf = renewed;
    await expect(parts.parts.transport.request("chat.send", SEND)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await vi.waitFor(() => expect(bff.calls.filter((c) => c.path === "/bff/session")).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(parts.adapter.stopped()).toBeNull();

    refusing = false;
    await expect(parts.parts.transport.request("chat.send", SEND)).resolves.toEqual({ runId: "r1", sessionKey: "k" });
    expect(sends(bff.calls).at(-1)?.headers.get("x-dewee-csrf")).toBe(renewed);
  });

  it("binds a page that starts signed in to that account, with nothing changed", async () => {
    const server = switchableBff();
    server.switchToB();
    const { parts, bff } = await boot(server.routes);
    expect(parts.adapter.stopped()).toBeNull();
    await parts.parts.transport.request("chat.send", SEND);
    expect(sends(bff.calls)[0]?.headers.get("x-dewee-account")).toBe(B.id);
    expect(sends(server.upstream)).toHaveLength(1);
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

  it("reaches the connected-source routes under the workspace, with checked parts only", async () => {
    const ID = "11111111-1111-4111-8111-111111111111";
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: "on" } } }),
      [`GET /bff/api/workspaces/ws_1/sources/rows?binding=${ID}&limit=10`]: () => Response.json({ snapshot_at: "t", rows: [] }),
      "POST /bff/api/workspaces/ws_1/connectors/google/connect": () =>
        Response.json({ authorization_url: "https://accounts.google.com/x" }),
      "DELETE /bff/api/workspaces/ws_1/connectors/google": () => Response.json({ disconnected: true }),
    });
    const t = parts.parts.transport;
    expect(await t.request("sources.rows.read", { bindingId: ID, limit: 10 })).toEqual({ snapshot_at: "t", rows: [] });
    expect(await t.request("connectors.google.connect", { products: ["calendar"] })).toEqual({
      authorization_url: "https://accounts.google.com/x",
    });
    const step = bff.calls.find((c) => c.path === "/bff/api/workspaces/ws_1/connectors/google/connect");
    expect(step?.body).toEqual({ products: ["calendar"] });
    // The person's own disconnect is a DELETE with the CSRF token and no body.
    expect(await t.request("connectors.google.disconnect", {})).toEqual({ disconnected: true });
    const gone = bff.calls.find((c) => c.method === "DELETE");
    expect(gone).toMatchObject({ path: "/bff/api/workspaces/ws_1/connectors/google" });
    expect(gone?.headers.get("x-dewee-csrf")).toBe(CSRF);
    expect(gone?.body).toBeUndefined();
    const before = bff.calls.length;
    await expect(t.request("sources.rows.read", { bindingId: "../x" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it("reads a conversation's run status under its encoded key once the server reports the entry", async () => {
    const key = "agent:super-agent:app:direct:u_1-1";
    const path = `/bff/api/workspaces/ws_1/sessions/${encodeURIComponent(key)}/status`;
    const ended = { running: false, run_id: null, last_run: { run_id: "r1", outcome: "cancelled", ended_at: "2026-12-01T00:00:00Z" } };
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () =>
        Response.json({ features: { chat: { state: "on", children: { run_status: { state: "on" } } } } }),
      [`GET ${path}`]: () => Response.json({ running: true, run_id: "r1" }),
      "GET /bff/api/workspaces/ws_1/sessions/gone/status": () =>
        Response.json({ error: { code: "not_found", message: "No." } }, { status: 404 }),
      "GET /bff/api/workspaces/ws_1/sessions/old/status": () =>
        Response.json({ error: { code: "unsupported", message: "No." } }, { status: 404 }),
      "GET /bff/api/workspaces/ws_1/sessions/ended/status": () => Response.json(ended),
    });
    await vi.waitFor(() => expect(parts.parts.capabilities.get("run-status")).toBe("live"));
    const t = parts.parts.transport;
    // How the last run ended reaches the screen as the server told it.
    expect(await t.request("chat.session.status", { sessionKey: "ended" })).toEqual(ended);
    const reads = new AbortController();
    expect(await t.request("chat.session.status", { agentId: "super-agent", sessionKey: key }, { signal: reads.signal })).toEqual({
      running: true,
      run_id: "r1",
    });
    const sent = bff.calls.filter((c) => c.path === path);
    expect(sent.map((c) => c.method)).toEqual(["GET"]);
    // The caller's signal reaches the request, so leaving the conversation cancels it.
    expect(sent[0]?.signal).toBeDefined();
    reads.abort();
    expect(sent[0]?.signal?.aborted).toBe(true);
    for (const [sessionKey, relayCode] of [
      ["gone", "not_found"],
      ["old", "unsupported"],
    ]) {
      const refused = await t.request("chat.session.status", { sessionKey }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(RpcError);
      expect((refused as RpcError).details).toMatchObject({ relayCode });
    }
    // A key that could name another path is refused before any request.
    const before = bff.calls.length;
    for (const sessionKey of ["a/b", "..", "", undefined]) {
      const refused = await t.request("chat.session.status", { sessionKey }).catch((e: unknown) => e);
      expect(clientReasonOf(refused)).toBe("incomplete-request");
    }
    expect(bff.calls.length).toBe(before);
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
    expect(history).toEqual({ messages: [{ id: "m250", role: "user", content: "Hi", createdAt: "t" }], before: "250" });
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
    expect(sent).toEqual({ runId: "r1", sessionKey: "k" });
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
    // Told apart from a failure the server reported: the run may still go on there.
    expect(events.at(-1)).toMatchObject({ payload: { interrupted: true } });
  });

  it("refuses every method outside the relay allowlist without a request", async () => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    for (const method of ["teams.get", "skills.list"] as const) {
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
    // A server-requested wait is kept between 1 second and 5 minutes, from the header as from the body.
    expect(toRpcError(429, null, "999999").retryAfterMs).toBe(300_000);
    expect(toRpcError(429, null, "0").retryAfterMs).toBe(1_000);
    expect(toRpcError(429, null, "30").retryAfterMs).toBe(30_000);
    expect(toRpcError(429, { error: { code: "rate_limited", retry_after_seconds: 999_999 } }).retryAfterMs).toBe(300_000);
  });

  it("reads each connected-source refusal of the relay into the problem the screens show", () => {
    const problem = (status: number, code: string, extra: Record<string, unknown> = {}) =>
      sourceProblem(toRpcError(status, { error: { code, message: "server text", ...extra } }));
    expect(problem(409, "source_not_connected", { details: { reason: "reconnect_required", owner_can_reconnect: true } })).toEqual({
      kind: "not-connected",
      reason: "reconnect_required",
      ownerCanReconnect: true,
    });
    // An unknown reason is dropped, and a missing flag means this person cannot reconnect it.
    expect(problem(409, "source_not_connected", { details: { reason: "Ask Bob" } })).toEqual({
      kind: "not-connected",
      reason: "not_connected",
      ownerCanReconnect: false,
    });
    expect(problem(429, "source_rate_limited", { retry_after_seconds: 12 })).toEqual({ kind: "rate-limited", retryAfterSeconds: 12 });
    expect(problem(422, "source_schema_mismatch").kind).toBe("schema");
    expect(problem(502, "source_unavailable").kind).toBe("unavailable");
    expect(problem(410, "google_confirmation_expired").kind).toBe("expired");
    expect(problem(404, "google_no_pending_connection").kind).toBe("expired");
    expect(problem(409, "google_client_not_configured").kind).toBe("not-set-up");
    expect(problem(503, "google_picker_unavailable").kind).toBe("picker-unavailable");
    expect(problem(403, "scope_required").kind).toBe("sign-in-again");
    expect(problem(404, "not_found").kind).toBe("gone");
    expect(problem(403, "forbidden").kind).toBe("forbidden");
  });

  it("reads a refused file type as final, passing on only a known reason code", () => {
    for (const reason of ["type_not_allowed", "declared_type_mismatch", "content_mismatch", "macro_content", "text_encoding_unsupported"]) {
      const refused = toRpcError(415, { error: { code: "media_type_refused", message: "no", details: { reason, mime: "x" } } });
      expect(refused.code, reason).toBe("INVALID_REQUEST");
      // The explicit flag, not the coerced `retryable`, which is false for any error without one.
      expect(refused.retryableFlag, reason).toBe(false);
      expect(refused.details, reason).toEqual({ relayCode: "media_type_refused", reason });
    }
    // No reason, an unknown code, free text or not text: the code alone, still final.
    for (const details of [undefined, {}, { reason: 7 }, { reason: "archive_nested" }, { reason: "Executables are not allowed" }]) {
      const refused = toRpcError(415, { error: { code: "media_type_refused", details } });
      expect(refused.code, JSON.stringify(details)).toBe("INVALID_REQUEST");
      expect(refused.retryableFlag, JSON.stringify(details)).toBe(false);
      expect(refused.details, JSON.stringify(details)).toEqual({ relayCode: "media_type_refused" });
    }
    expect(toRpcError(400, { error: { code: "invalid_request", details: "x" } }).details).toEqual({ relayCode: "invalid_request" });
  });

  it("reads the BFF's outage answer for any upstream 5xx as retryable, with its wait", () => {
    // The Worker answers every upstream 5xx, JSON or not, with its own envelope and the upstream status.
    const outage = toRpcError(503, { error: { code: "upstream_unavailable", message: "", retry_after_seconds: 45 } }, "45");
    expect(outage.code).toBe("UNAVAILABLE");
    expect(outage.retryAfterMs).toBe(45_000);
    expect(classifyError(outage)).toMatchObject({ kind: "unavailable", retryable: true });
    const noWait = toRpcError(500, { error: { code: "upstream_unavailable", message: "" } }, null);
    expect(noWait.retryAfterMs).toBeUndefined();
    expect(classifyError(noWait)).toMatchObject({ kind: "unavailable", retryable: true });
  });

  it("reads this month's usage and the spend caps for the Usage screen, as GETs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T15:04:05.678Z"));
    try {
      const usage = "/bff/api/workspaces/ws_1/usage?from=2026-12-01T00%3A00%3A00Z&to=2026-12-12T15%3A04%3A05Z&group_by=agent";
      const { parts, bff } = await boot({
        "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
        [`GET ${usage}`]: () =>
          Response.json({
            from: "2026-12-01T00:00:00Z",
            currency: "USD",
            breakdown_group_by: "agent",
            total_cost: 3.25,
            breakdown: [
              { key: "a1", total_cost: 3 },
              { key: "a2", total_cost: 0.25 },
            ],
          }),
        "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [{ key: "lan-bot", id: "a1", name: "Lan Bot" }] }),
        "GET /bff/api/workspaces/ws_1/usage/caps": () =>
          Response.json({
            policies: [
              {
                agent_id: null,
                provider_id: null,
                provider_type: null,
                model_id: null,
                window: "month",
                enabled: true,
                max_cost_micros: 20_000_000,
              },
            ],
            utilization: [],
          }),
      });
      await vi.waitFor(() => expect(parts.parts.capabilities.get("usage")).toBe("live"));
      const t = parts.parts.transport;
      expect(await t.request("usage.summary")).toEqual({
        spent: 3.25,
        currency: "USD",
        periodStart: "2026-12-01T00:00:00Z",
        breakdown: [
          { id: "a1", kind: "agent", amount: 3, label: "Lan Bot" },
          { id: "a2", kind: "agent", amount: 0.25 },
        ],
      });
      // The policy carries no id, so it is not listed on its own.
      expect(await t.request("quota.usage")).toEqual({ currency: "USD", monthlyCap: 20, caps: [] });
      const sent = bff.calls.filter((c) => c.path.startsWith("/bff/api/workspaces/ws_1/usage"));
      expect(sent.map((c) => [c.method, c.path])).toEqual([
        ["GET", usage],
        ["GET", "/bff/api/workspaces/ws_1/usage/caps"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a spend cap change with its body", async () => {
    const id = "00000000-0000-4000-8000-0000000000c1";
    const path = `/bff/api/workspaces/ws_1/usage/caps/${id}`;
    const { parts, bff } = await boot({ [`PATCH ${path}`]: () => Response.json({ policy: {} }) });
    await parts.parts.transport.request("usage.caps.update", { policyId: id, policy: { enabled: false } });
    const sent = bff.calls.filter((c) => c.method === "PATCH");
    expect(sent.map((c) => [c.path, c.body, c.headers.get("content-type")])).toEqual([[path, { enabled: false }, "application/json"]]);
  });

  it("reads and changes the workspace Computer Use policy", async () => {
    const path = "/bff/api/workspaces/ws_1/computer/policy";
    const { parts, bff } = await boot({
      [`GET ${path}`]: () => Response.json({ preset: "adaptive" }),
      [`PUT ${path}`]: () => Response.json({ preset: "strict", changed: true }),
    });
    const t = parts.parts.transport;
    await t.request("computer.policy.get");
    await t.request("computer.policy.set", { change: { preset: "strict" } });
    const before = bff.calls.length;
    await expect(t.request("computer.policy.set", { change: { preset: "off" } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
    expect(bff.calls.filter((c) => c.path === path).map((c) => [c.method, c.body, c.headers.get("content-type")])).toEqual([
      ["GET", undefined, null],
      ["PUT", { preset: "strict" }, "application/json"],
    ]);
  });

  it("reads a chosen period's usage with the range the screen sends, and refuses half a range before asking", async () => {
    const usage = "/bff/api/workspaces/ws_1/usage?from=2026-11-01T00%3A00%3A00Z&to=2026-12-01T00%3A00%3A00Z&group_by=agent";
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
      [`GET ${usage}`]: () =>
        Response.json({ from: "2026-11-01T00:00:00Z", currency: "USD", breakdown_group_by: "agent", total_cost: 7, breakdown: [] }),
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [] }),
    });
    await vi.waitFor(() => expect(parts.parts.capabilities.get("usage")).toBe("live"));
    const t = parts.parts.transport;
    expect(await t.request("usage.summary", { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" })).toEqual({
      spent: 7,
      currency: "USD",
      periodStart: "2026-11-01T00:00:00Z",
      breakdown: [],
    });
    const before = bff.calls.length;
    await expect(t.request("usage.summary", { from: "2026-11-01T00:00:00Z" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
    expect(bff.calls.filter((c) => c.path.startsWith("/bff/api/workspaces/ws_1/usage")).map((c) => c.path)).toEqual([usage]);
  });

  it("hands the relay's refusal of a range to the screen as an invalid request", async () => {
    const usage = "/bff/api/workspaces/ws_1/usage?from=2024-01-01T00%3A00%3A00Z&to=2026-12-01T00%3A00%3A00Z&group_by=agent";
    const { parts } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
      [`GET ${usage}`]: () =>
        Response.json({ error: { code: "invalid_request", message: "The usage range or a filter is not valid." } }, { status: 400 }),
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [] }),
    });
    await vi.waitFor(() => expect(parts.parts.capabilities.get("usage")).toBe("live"));
    const err = await parts.parts.transport
      .request("usage.summary", { from: "2024-01-01T00:00:00Z", to: "2026-12-01T00:00:00Z" })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "INVALID_REQUEST" });
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind: "invalid", retryable: false });
  });

  it("keeps the Usage screen on for a member whose caps read is refused, re-reading the map at most once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
    try {
      const usage = "/bff/api/workspaces/ws_1/usage?from=2026-12-01T00%3A00%3A00Z&to=2026-12-12T15%3A04%3A05Z&group_by=agent";
      const { parts, bff } = await boot({
        "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
        [`GET ${usage}`]: () => Response.json({ breakdown_group_by: "agent", total_cost: 1, breakdown: [{ key: "a1", total_cost: 1 }] }),
        "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ error: { code: "forbidden", message: "No." } }, { status: 403 }),
        "GET /bff/api/workspaces/ws_1/usage/caps": () => Response.json({ error: { code: "forbidden", message: "No." } }, { status: 403 }),
      });
      const caps = parts.parts.capabilities;
      await vi.waitFor(() => expect(caps.get("usage")).toBe("live"));
      const reads = () => bff.calls.filter((c) => c.path.endsWith("/capabilities")).length;
      const before = reads();
      for (let i = 0; i < 3; i++)
        await expect(parts.parts.transport.request("quota.usage")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      await vi.waitFor(() => expect(reads()).toBe(before + 1));
      expect(caps.get("usage")).toBe("live");
      // The usage read itself still answers, unlabelled when the agent list cannot be read.
      expect(await parts.parts.transport.request("usage.summary")).toEqual({
        spent: 1,
        breakdown: [{ id: "a1", kind: "agent", amount: 1 }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands a usage refusal or the group switched off to the screen as the server's own answer", async () => {
    const refuse = (status: number, code: string) => () => Response.json({ error: { code, message: "No." } }, { status });
    const { parts } = await boot({
      "GET /bff/api/workspaces/ws_1/usage/caps": refuse(403, "forbidden"),
    });
    const t = parts.parts.transport;
    const denied = await t.request("quota.usage").catch((e: unknown) => e);
    expect(classifyError(denied, { operation: "read" })).toMatchObject({ kind: "denied", retryable: false });
    // The usage group switched off: 404 `client_unavailable`, which retrying does not change.
    const off = await boot({ "GET /bff/api/workspaces/ws_1/usage/caps": refuse(404, "client_unavailable") });
    const offErr = await off.parts.parts.transport.request("quota.usage").catch((e: unknown) => e);
    expect(classifyError(offErr, { operation: "read" })).toMatchObject({ kind: "unavailable", retryable: false });
    // While the capability read reports the group off, the Usage screen stays gated with its reason.
    const gated = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () =>
        Response.json({ features: { chat: { state: "on" }, usage: { state: "off", reason: "client_unavailable" } } }),
    });
    await vi.waitFor(() => expect(gated.parts.parts.capabilities.get("chat")).toBe("live"));
    expect(gated.parts.parts.capabilities.get("usage")).toBe("gated");
  });

  it.each([
    [403, "forbidden", "denied"],
    [403, "scope_required", "denied"],
    [404, "client_unavailable", "unavailable"],
  ])("hands a usage.summary %i %s to the screen as %s, without a retry", async (status, code, kind) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
    try {
      const usage = "/bff/api/workspaces/ws_1/usage?from=2026-12-01T00%3A00%3A00Z&to=2026-12-12T15%3A04%3A05Z&group_by=agent";
      const { parts, bff } = await boot({
        [`GET ${usage}`]: () => Response.json({ error: { code, message: "No." } }, { status }),
        "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [] }),
      });
      const err = await parts.parts.transport.request("usage.summary").catch((e: unknown) => e);
      expect(classifyError(err, { operation: "read" })).toMatchObject({ kind, retryable: false });
      expect(err).toMatchObject({ details: { relayCode: code } });
      expect(bff.calls.filter((c) => c.path === usage)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers usage without waiting on a slow agent list, and stops that read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T15:04:05Z"));
    try {
      const usage = "/bff/api/workspaces/ws_1/usage?from=2026-12-01T00%3A00%3A00Z&to=2026-12-12T15%3A04%3A05Z&group_by=agent";
      let agentsSignal: AbortSignal | null | undefined;
      const { parts } = await boot({
        [`GET ${usage}`]: () => Response.json({ breakdown_group_by: "agent", total_cost: 2, breakdown: [{ key: "a1", total_cost: 2 }] }),
        "GET /bff/api/workspaces/ws_1/agents": (call) => {
          agentsSignal = call.signal;
          return new Promise<Response>(() => {});
        },
      });
      // Fake only the grace timer from here, so the test does not spend the second for real.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-12-12T15:04:05Z") });
      const answer = parts.parts.transport.request("usage.summary");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await answer).toEqual({
        spent: 2,
        breakdown: [{ id: "a1", kind: "agent", amount: 2 }],
      });
      expect(agentsSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
  const DOCUMENTS = "/bff/api/workspaces/ws_1/knowledge/documents";

  it("reads the Knowledge documents and one document for the Knowledge screen, as GETs", async () => {
    const row = {
      id: DOC,
      title: "Return policy",
      path: "policies/returns.md",
      doc_type: "markdown",
      scope: "shared",
      summary: "",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-10T08:00:00Z",
    };
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: "on" }, knowledge: { state: "on" } } }),
      [`GET ${DOCUMENTS}?limit=25`]: () => Response.json({ documents: [row, { title: "no id" }], next_cursor: "eyJwIjoyfQ" }),
      [`GET ${DOCUMENTS}?filter=team&limit=25&cursor=eyJwIjoyfQ`]: () => Response.json({ documents: [] }),
      [`GET ${DOCUMENTS}/${DOC}`]: () => Response.json({ document: { ...row, content: "" } }),
    });
    await vi.waitFor(() => expect(parts.parts.capabilities.get("knowledge")).toBe("live"));
    const t = parts.parts.transport;
    const doc = {
      id: DOC,
      title: "Return policy",
      path: "policies/returns.md",
      docType: "markdown",
      scope: "shared",
      summary: "",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-10T08:00:00Z",
    };
    // A row without an id is dropped; the cursor is carried for the next page.
    expect(await t.request("knowledge.documents.list")).toEqual({ documents: [doc], nextCursor: "eyJwIjoyfQ" });
    // No `next_cursor`: the last page.
    expect(await t.request("knowledge.documents.list", { filter: "team", cursor: "eyJwIjoyfQ" })).toEqual({ documents: [] });
    // An empty text is carried as empty, not as missing.
    expect(await t.request("knowledge.documents.get", { documentId: DOC })).toEqual({ document: { ...doc, content: "" } });
    const sent = bff.calls.filter((c) => c.path.startsWith("/bff/api/workspaces/ws_1/knowledge"));
    expect(sent.map((c) => [c.method, c.path])).toEqual([
      ["GET", `${DOCUMENTS}?limit=25`],
      ["GET", `${DOCUMENTS}?filter=team&limit=25&cursor=eyJwIjoyfQ`],
      ["GET", `${DOCUMENTS}/${DOC}`],
    ]);
  });

  it.each([
    ["knowledge.documents.list", { filter: "private" }],
    ["knowledge.documents.list", { filter: "" }],
    ["knowledge.documents.list", { cursor: "a=b" }],
    ["knowledge.documents.list", { cursor: "" }],
    ["knowledge.documents.get", {}],
    ["knowledge.documents.get", { documentId: "../entities" }],
    ["knowledge.documents.get", { documentId: `${DOC}/x` }],
    ["knowledge.documents.get", { documentId: encodeURIComponent(DOC).replace("-", "%2D") }],
  ] as const)("refuses %s with %j before any request", async (method, params) => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    await expect(parts.parts.transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it.each([
    [403, "forbidden", "denied"],
    [403, "scope_required", "denied"],
    [404, "client_unavailable", "unavailable"],
    [404, "not_found", "not-found"],
  ])("hands a Knowledge read's %i %s to the screen as %s, without a retry", async (status, code, kind) => {
    const { parts, bff } = await boot({
      [`GET ${DOCUMENTS}?limit=25`]: () => Response.json({ error: { code, message: "No." } }, { status }),
      [`GET ${DOCUMENTS}/${DOC}`]: () => Response.json({ error: { code, message: "No." } }, { status }),
    });
    for (const [method, params, path] of [
      ["knowledge.documents.list", undefined, `${DOCUMENTS}?limit=25`],
      ["knowledge.documents.get", { documentId: DOC }, `${DOCUMENTS}/${DOC}`],
    ] as const) {
      const err = await parts.parts.transport.request(method, params).catch((e: unknown) => e);
      expect(classifyError(err, { operation: "read" }), method).toMatchObject({ kind, retryable: false });
      expect(err).toMatchObject({ details: { relayCode: code } });
      expect(bff.calls.filter((c) => c.path === path)).toHaveLength(1);
    }
  });

  const SEARCH = "/bff/api/workspaces/ws_1/knowledge/search";

  it("searches the Knowledge Base as one POST with the CSRF header, the trimmed query and the caller's signal", async () => {
    const hit = { document: { id: DOC, title: "Return policy", scope: "shared", summary: "Refunds" }, score: 0.82 };
    const { parts, bff } = await boot({
      [`POST ${SEARCH}`]: () => Response.json({ results: [hit, { document: { title: "no id" } }, { document: { id: DOC } }] }),
    });
    const t = parts.parts.transport;
    const controller = new AbortController();
    const answer = await t.request("knowledge.documents.search", { query: "  return policy　", limit: 10 }, { signal: controller.signal });
    // A malformed hit stays in its place as null; a missing score stays missing.
    expect(answer).toEqual({
      results: [
        { document: { id: DOC, title: "Return policy", scope: "shared", summary: "Refunds" }, score: 0.82 },
        null,
        { document: { id: DOC } },
      ],
    });
    await t.request("knowledge.documents.search", { query: "Lan Bình" });
    const sent = bff.calls.filter((c) => c.path.startsWith(SEARCH));
    expect(sent.map((c) => [c.method, c.path, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("content-type")])).toEqual([
      ["POST", SEARCH, { query: "return policy", limit: 10 }, CSRF, "application/json"],
      ["POST", SEARCH, { query: "Lan Bình" }, CSRF, "application/json"],
    ]);
    expect(sent[0]?.signal).toBe(controller.signal);
  });

  it.each([
    [undefined],
    [{}],
    [{ query: "" }],
    [{ query: " ﻿ " }],
    [{ query: null }],
    [{ query: "😀".repeat(501) }],
    [{ query: "a", limit: null }],
    [{ query: "a", limit: 0 }],
    [{ query: "a", limit: 51 }],
    [{ query: "a", filter: "team" }],
  ])("refuses knowledge.documents.search with %j before any request", async (params) => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("knowledge.documents.search", params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it.each([
    [403, "forbidden", "denied"],
    [403, "scope_required", "denied"],
    [404, "client_unavailable", "unavailable"],
    [429, "rate_limited", "rate-limited"],
    [503, "upstream_unavailable", "unavailable"],
  ])("hands the search's %i %s to the screen as %s, sent once", async (status, code, kind) => {
    const { parts, bff } = await boot({
      [`POST ${SEARCH}`]: () =>
        Response.json({ error: { code, message: "No." } }, { status, headers: status === 429 ? { "retry-after": "42" } : {} }),
    });
    const err = await parts.parts.transport.request("knowledge.documents.search", { query: "returns" }).catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind });
    expect(err).toMatchObject({ details: { relayCode: code } });
    if (status === 429) expect(err).toMatchObject({ retryAfterMs: 42_000 });
    expect(bff.calls.filter((c) => c.path === SEARCH)).toHaveLength(1);
  });

  const WS_SEARCH = "/bff/api/workspaces/ws_1/search";

  it("runs the workspace search as one POST with the CSRF header, the checked body and the caller's signal", async () => {
    const { parts, bff } = await boot({
      [`POST ${WS_SEARCH}`]: () =>
        Response.json({
          sections: [
            {
              scope: "agents",
              status: "ok",
              total: 1,
              total_capped: false,
              results: [
                {
                  id: "uuid-1",
                  kind: "agent",
                  title: [{ text: "Sales", match: true }],
                  updated_at: "2026-12-15T08:00:00Z",
                  open: { agent_key: "sales" },
                },
              ],
            },
          ],
        }),
    });
    const t = parts.parts.transport;
    const controller = new AbortController();
    const answer = await t.request("search.query", { q: " sales ", scopes: ["agents"] }, { signal: controller.signal });
    expect(answer).toEqual({
      sections: [
        {
          scope: "agents",
          status: "ok",
          total: 1,
          totalCapped: false,
          results: [
            {
              id: "uuid-1",
              kind: "agent",
              title: [{ text: "Sales", match: true }],
              updatedAt: "2026-12-15T08:00:00Z",
              open: { agent_key: "sales" },
            },
          ],
        },
      ],
    });
    const sent = bff.calls.filter((c) => c.path.startsWith(WS_SEARCH));
    expect(sent.map((c) => [c.method, c.path, c.body, c.headers.get("x-dewee-csrf")])).toEqual([
      ["POST", WS_SEARCH, { q: "sales", scopes: ["agents"] }, CSRF],
    ]);
    expect(sent[0]?.signal).toBe(controller.signal);
  });

  it.each([[undefined], [{ q: "a" }], [{ q: "ab", scopes: ["messages"] }], [{ q: "ab", cursor: "c1" }], [{ q: "ab", limit: null }]])(
    "refuses search.query with %j before any request",
    async (params) => {
      const { parts, bff } = await boot({});
      const before = bff.calls.length;
      await expect(parts.parts.transport.request("search.query", params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(bff.calls.length).toBe(before);
    },
  );

  it.each([
    [403, "scope_required", "denied"],
    [404, "client_unavailable", "unavailable"],
    [429, "rate_limited", "rate-limited"],
    [502, "upstream_unavailable", "unavailable"],
  ])("hands the workspace search's %i %s to the screen as %s, sent once", async (status, code, kind) => {
    const { parts, bff } = await boot({ [`POST ${WS_SEARCH}`]: () => Response.json({ error: { code, message: "No." } }, { status }) });
    const err = await parts.parts.transport.request("search.query", { q: "returns" }).catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind });
    expect(err).toMatchObject({ details: { relayCode: code } });
    expect(bff.calls.filter((c) => c.path === WS_SEARCH)).toHaveLength(1);
  });

  const ACTIVITY = "/bff/api/workspaces/ws_1/activity";
  const CONNECTORS = "/bff/api/workspaces/ws_1/connectors";
  const INSTALLED = "/bff/api/workspaces/ws_1/installed";
  const MCP = `mcp_${DOC}`;

  it("reads the activity feed for the Audit log and the connector inventory for the Connectors screen, as GETs", async () => {
    const row = {
      at: "2026-12-12T09:16:02Z",
      actor_chain: [{ kind: "user", id: "u_1", name: "Lan" }],
      action: "email.send",
      target: { type: "chat", id: "agent:quote:main" },
      outcome: "succeeded",
      trace_ref: DOC,
    };
    const connector = {
      id: MCP,
      kind: "mcp",
      name: "Sheets",
      transport: "sse",
      enabled: true,
      status: "authorization_required",
      needs_reconnect: true,
    };
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () =>
        Response.json({ features: { chat: { state: "on" }, activity: { state: "on" }, connectors: { state: "on" } } }),
      [`GET ${ACTIVITY}?limit=50`]: () =>
        Response.json({ rows: [row, { at: "x" }], next_cursor: "eyJwIjoyfQ", unavailable_sources: ["audit"] }),
      [`GET ${ACTIVITY}?outcome=unknown&limit=50&cursor=eyJwIjoyfQ`]: () => Response.json({ rows: [] }),
      [`GET ${CONNECTORS}`]: () => Response.json({ connectors: [connector], truncated: true }),
      [`GET ${INSTALLED}?kind=skill`]: () =>
        Response.json({ items: [{ name: "pdf", version: "3", source: "workspace", status: "active" }] }),
      [`GET ${INSTALLED}?kind=package`]: () => Response.json({ items: [], unavailable_sources: ["pip"] }),
    });
    await vi.waitFor(() => expect(parts.parts.capabilities.get("audit")).toBe("live"));
    expect(parts.parts.capabilities.get("plugins")).toBe("live");
    const t = parts.parts.transport;
    // A malformed row stays in place as null, so the screen still sees it; the cursor and the unread log are carried.
    expect(await t.request("activity.list")).toEqual({
      rows: [
        {
          at: "2026-12-12T09:16:02Z",
          actors: [{ kind: "user", id: "u_1", name: "Lan" }],
          action: "email.send",
          target: { type: "chat", id: "agent:quote:main" },
          outcome: "succeeded",
          traceRef: DOC,
        },
        null,
      ],
      nextCursor: "eyJwIjoyfQ",
      unavailableSources: ["audit"],
    });
    expect(await t.request("activity.list", { outcome: "unknown", cursor: "eyJwIjoyfQ" })).toEqual({ rows: [] });
    expect(await t.request("connectors.list")).toEqual({
      connectors: [
        { id: MCP, kind: "mcp", name: "Sheets", transport: "sse", enabled: true, status: "authorization_required", needsReconnect: true },
      ],
      truncated: true,
    });
    expect(await t.request("installed.list", { kind: "skill" })).toEqual({
      items: [{ name: "pdf", version: "3", source: "workspace", status: "active" }],
    });
    expect(await t.request("installed.list", { kind: "package" })).toEqual({ items: [], unavailableSources: ["pip"] });
    const sent = bff.calls.filter((c) => /\/(activity|connectors|installed)/.test(c.path));
    expect(sent.map((c) => [c.method, c.path])).toEqual([
      ["GET", `${ACTIVITY}?limit=50`],
      ["GET", `${ACTIVITY}?outcome=unknown&limit=50&cursor=eyJwIjoyfQ`],
      ["GET", CONNECTORS],
      ["GET", `${INSTALLED}?kind=skill`],
      ["GET", `${INSTALLED}?kind=package`],
    ]);
  });

  const RECONNECT_KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const RECONNECT = `${CONNECTORS}/${MCP}/reconnect`;

  it("reconnects a connector as one POST of `{}` with the CSRF header and the person's key, and no signal", async () => {
    const link = `https://dewee.example/workspaces/ws_1/mcp/${DOC}?tab=credentials`;
    const { parts, bff } = await boot({
      [`POST ${RECONNECT}`]: () => Response.json({ handoff_url: link, expires_at: "2026-12-13T05:10:00.000Z" }),
    });
    const t = parts.parts.transport;
    expect(await t.request("connectors.reconnect", { connectorId: MCP, idempotencyKey: RECONNECT_KEY })).toEqual({
      handoffUrl: link,
      expiresAt: "2026-12-13T05:10:00.000Z",
    });
    const sent = bff.calls.filter((c) => c.path.startsWith(RECONNECT));
    expect(
      sent.map((c) => [c.method, c.path, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("idempotency-key"), c.signal ?? null]),
    ).toEqual([["POST", RECONNECT, {}, CSRF, RECONNECT_KEY, null]]);
    // No other request carries a key.
    expect(bff.calls.filter((c) => !c.path.startsWith(RECONNECT) && c.headers.get("idempotency-key") !== null)).toEqual([]);
  });

  it.each([
    [undefined],
    [{ connectorId: MCP }],
    [{ idempotencyKey: RECONNECT_KEY }],
    [{ connectorId: ` ${MCP}`, idempotencyKey: RECONNECT_KEY }],
    [{ connectorId: `${MCP}﻿`, idempotencyKey: RECONNECT_KEY }],
    [{ connectorId: MCP, idempotencyKey: "retry-1" }],
  ])("refuses connectors.reconnect with %j before any request", async (params) => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("connectors.reconnect", params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  const WS = "/bff/api/workspaces/ws_1";
  const WIRE_APPROVAL = {
    id: "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa",
    external_id: "exec-1",
    command_summary: "Deploy",
    command: "deploy",
    command_hash: "sha256:a",
    status: "pending",
    created_at: 1_765_000_000,
    expires_at: 1_765_003_600,
    expired: false,
    actionable: true,
    approve_allowed: true,
  };

  it("reads a decider's approvals workspace-wide, and falls back to the person's own, read only, when that is refused", async () => {
    const forbidden = () => Response.json({ error: { code: "workspace_approvals_forbidden", message: "No." } }, { status: 403 });
    let workspaceRead: () => Response = () => Response.json({ approvals: [WIRE_APPROVAL], total: 1 });
    const { parts, bff } = await boot({
      [`GET ${WS}/approvals?scope=workspace&status=pending&limit=100`]: () => workspaceRead(),
      [`GET ${WS}/approvals?scope=mine&status=pending&limit=100`]: () => Response.json({ approvals: [WIRE_APPROVAL], total: 1 }),
    });
    const t = parts.parts.transport;
    const decider = await t.request<{ pending: Record<string, unknown>[] }>("exec.approval.list", {});
    expect(decider.pending).toEqual([expect.objectContaining({ id: "exec-1", canDecide: true, expiresAt: 1_765_003_600_000 })]);
    workspaceRead = forbidden;
    const member = await t.request<{ pending: Record<string, unknown>[] }>("exec.approval.list", {}, { fresh: true });
    expect(member.pending).toEqual([expect.objectContaining({ id: "exec-1", canDecide: false })]);
    expect(bff.calls.filter((c) => c.path.includes("/approvals")).map((c) => c.path)).toEqual([
      `${WS}/approvals?scope=workspace&status=pending&limit=100`,
      `${WS}/approvals?scope=workspace&status=pending&limit=100`,
      `${WS}/approvals?scope=mine&status=pending&limit=100`,
    ]);
  });

  it("carries why the workflow withholds approve on the approvals read, as a known code only", async () => {
    const blocked = (reason: string) => ({ ...WIRE_APPROVAL, approve_allowed: false, approve_blocked_reason: reason });
    const { parts } = await boot({
      [`GET ${WS}/approvals?scope=workspace&status=pending&limit=100`]: () =>
        Response.json({
          approvals: [
            blocked("requester_cannot_decide"),
            { ...blocked("a_newer_code"), id: "6f1c0f4e-1111-4c2b-9d3e-bbbbbbbbbbbb", external_id: "exec-2" },
          ],
          total: 2,
        }),
    });
    const { pending } = await parts.parts.transport.request<{ pending: Record<string, unknown>[] }>("exec.approval.list", {});
    expect(pending[0]).toMatchObject({ id: "exec-1", approveAllowed: false, approveBlockedReason: "requester_cannot_decide" });
    expect(pending[1]).toMatchObject({ id: "exec-2", approveAllowed: false });
    expect(pending[1]).not.toHaveProperty("approveBlockedReason");
  });

  it("reads a requester's decided approvals as their own only, never workspace-wide, even for a decider", async () => {
    const own = (status: string, over: Record<string, unknown> = {}) =>
      Response.json({ approvals: [{ ...WIRE_APPROVAL, id: `row-${status}`, external_id: "", status, ...over }], total: 1 });
    const { parts, bff } = await boot({
      [`GET ${WS}/approvals?scope=mine&status=approved&limit=20`]: () => own("approved", { resolved_at: 1_765_000_300 }),
      [`GET ${WS}/approvals?scope=mine&status=denied&limit=20`]: () =>
        own("denied", { decision_reason: "Not now", resolved_at: 1_765_000_500 }),
      [`GET ${WS}/approvals?scope=mine&status=expired&limit=20`]: () => own("expired", { expires_at: 1_765_000_400 }),
      [`GET ${WS}/approvals?scope=mine&status=pending&limit=100`]: () => own("pending"),
    });
    const { decided } = await parts.parts.transport.request<{ decided: Record<string, unknown>[] }>("exec.approval.decided", {});
    expect(decided.map((a) => [a.id, a.status])).toEqual([
      ["row-denied", "denied"],
      ["row-expired", "expired"],
      ["row-approved", "approved"],
    ]);
    expect(decided[0]).toMatchObject({ decisionReason: "Not now", canDecide: false });
    const reads = bff.calls.filter((c) => c.path.includes("/approvals")).map((c) => c.path);
    expect(reads.sort()).toEqual(
      ["approved", "denied", "expired", "pending"]
        .map((status) => `${WS}/approvals?scope=mine&status=${status}&limit=${status === "pending" ? 100 : 20}`)
        .sort(),
    );
    expect(reads.some((path) => path.includes("scope=workspace"))).toBe(false);
  });

  it("says approvals may be cut off when the server answers a full page, whose total is the page's own length", async () => {
    const page = (n: number) => Array.from({ length: n }, () => WIRE_APPROVAL);
    let size = 100;
    const { parts } = await boot({
      [`GET ${WS}/approvals?scope=workspace&status=pending&limit=100`]: () => Response.json({ approvals: page(size), total: size }),
    });
    const t = parts.parts.transport;
    const full = await t.request<{ pending: unknown[]; more: boolean }>("exec.approval.list", {});
    expect(full.pending).toHaveLength(100);
    expect(full.more).toBe(true);
    size = 99;
    expect((await t.request<{ more: boolean }>("exec.approval.list", {}, { fresh: true })).more).toBe(false);
  });

  it("decides a workflow approval served without a hash by naming its type, and an exec one only with its hash", async () => {
    const id = "wfnode:run-1:approve_step:1";
    const path = `${WS}/approvals/${encodeURIComponent(id)}`;
    const { parts, bff } = await boot({
      [`POST ${path}/approve`]: () => Response.json({ approval: { ...WIRE_APPROVAL, status: "approved" } }),
      [`POST ${path}/deny`]: () => Response.json({ approval: { ...WIRE_APPROVAL, status: "denied" } }),
    });
    const t = parts.parts.transport;
    const wf = { id, commandHash: "", approvalType: "workflow_node", idempotencyKey: RECONNECT_KEY };
    await t.request("exec.approval.approve", wf);
    await t.request("exec.approval.deny", { ...wf, reason: " wrong data " });
    expect(bff.calls.filter((c) => c.path.startsWith(path)).map((c) => [c.path, c.body])).toEqual([
      [`${path}/approve`, { approval_type: "workflow_node" }],
      [`${path}/deny`, { approval_type: "workflow_node", reason: "wrong data" }],
    ]);
    const before = bff.calls.length;
    await expect(
      t.request("exec.approval.approve", { id: "exec-1", commandHash: "", approvalType: "exec_shell", idempotencyKey: RECONNECT_KEY }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST", clientReason: "incomplete-request" });
    expect(bff.calls.length).toBe(before);
  });

  it("lists a workflow approval by its external id with its row id, and a decision sent to the row id has no encoded colon", async () => {
    const row = WIRE_APPROVAL.id;
    const wf = { ...WIRE_APPROVAL, external_id: `wfnode:${row}:gate:1`, approval_type: "workflow_node", command: "", command_hash: "" };
    const { parts, bff } = await boot({
      [`GET ${WS}/approvals?scope=workspace&status=pending&limit=100`]: () => Response.json({ approvals: [wf], total: 1 }),
      [`POST ${WS}/approvals/${row}/approve`]: () => Response.json({ approval: { ...wf, status: "approved" } }),
    });
    const t = parts.parts.transport;
    const { pending } = await t.request<{ pending: Record<string, unknown>[] }>("exec.approval.list", {});
    expect(pending[0]).toMatchObject({ id: `wfnode:${row}:gate:1`, rowId: row });
    await t.request("exec.approval.approve", {
      id: pending[0]?.rowId,
      commandHash: "",
      approvalType: "workflow_node",
      idempotencyKey: RECONNECT_KEY,
    });
    const sent = bff.calls.filter((c) => c.method === "POST" && c.path.includes("/approvals/")).map((c) => c.path);
    expect(sent).toEqual([`${WS}/approvals/${row}/approve`]);
    expect(sent[0]).not.toContain("%3A");
  });

  it("decides as one POST with the CSRF header, the person's key and the reviewed hash, and keeps a conflict's reason", async () => {
    let answer = () => Response.json({ approval: { ...WIRE_APPROVAL, status: "approved" } });
    const { parts, bff } = await boot({ [`POST ${WS}/approvals/exec-1/approve`]: () => answer() });
    const t = parts.parts.transport;
    const params = { id: "exec-1", commandHash: "sha256:a", idempotencyKey: RECONNECT_KEY };
    expect(await t.request("exec.approval.approve", params)).toMatchObject({ resolved: true });
    const sent = bff.calls.filter((c) => c.path.endsWith("/approve"));
    expect(sent.map((c) => [c.method, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("idempotency-key"), c.signal ?? null])).toEqual([
      ["POST", { command_hash: "sha256:a" }, CSRF, RECONNECT_KEY, null],
    ]);
    answer = () =>
      Response.json(
        { error: { code: "approval_conflict", message: "Taken.", details: { reason: "already_decided" } }, approval: {} },
        { status: 409 },
      );
    await expect(t.request("exec.approval.approve", params)).rejects.toMatchObject({
      code: "FAILED_PRECONDITION",
      details: { relayCode: "approval_conflict", reason: "already_decided" },
    });
    // A workflow approval withdrawn because its run ended keeps its reason.
    answer = () =>
      Response.json(
        { error: { code: "approval_conflict", message: "Withdrawn.", details: { reason: "approval_run_not_waiting" } }, approval: {} },
        { status: 409 },
      );
    await expect(t.request("exec.approval.approve", params)).rejects.toMatchObject({
      details: { relayCode: "approval_conflict", reason: "approval_run_not_waiting" },
    });
    // The workflow's reason for refusing this person's approve keeps its code.
    for (const reason of ["requester_cannot_decide", "draft_changed", "optimizer_draft", "invalid_scope"]) {
      answer = () =>
        Response.json(
          { error: { code: "approval_conflict", message: "You asked for it.", details: { reason } }, approval: {} },
          { status: 409 },
        );
      await expect(t.request("exec.approval.approve", params)).rejects.toMatchObject({
        details: { relayCode: "approval_conflict", reason },
      });
    }
    // The server's text is never a reason.
    answer = () =>
      Response.json({ error: { code: "approval_conflict", message: "", details: { reason: "Someone did" } } }, { status: 409 });
    const unknown = (await t.request("exec.approval.approve", params).catch((e: unknown) => e)) as { details?: Record<string, unknown> };
    expect(unknown.details).toEqual({ relayCode: "approval_conflict" });
  });

  it.each([
    ["exec.approval.approve", { id: "exec-1", commandHash: "sha256:a" }],
    ["exec.approval.approve", { id: "..", commandHash: "sha256:a", idempotencyKey: "7c9e6679-7425-40de-944b-e07fc1f90ae7" }],
    ["exec.approval.deny", { id: "exec-1", commandHash: "sha256:a", idempotencyKey: "7c9e6679-7425-40de-944b-e07fc1f90ae7" }],
    ["native_task.get", { taskId: "abc" }],
    ["teams.tasks.list", { teamId: "../x" }],
    ["run.timeline.get", { runId: "a/b" }],
  ] as const)("refuses %s with %j before any request", async (method, params) => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    await expect(parts.parts.transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it("reads the person's own tasks, team tasks and run steps in the shapes the screens read", async () => {
    const task = { id: DOC, subject: "Report", status: "running", display_state: "running", agent_key: "writer", progress_percent: 10 };
    const { parts, bff } = await boot({
      [`GET ${WS}/tasks?mine=true&limit=100`]: () => Response.json({ tasks: [task], has_more: true }),
      [`GET ${WS}/tasks/${DOC}`]: () => Response.json({ task }),
      [`GET ${WS}/teams`]: () => Response.json({ teams: [{ id: DOC, name: "Ops" }] }),
      [`GET ${WS}/teams/${DOC}/tasks?filter=all&limit=100`]: () =>
        Response.json({ tasks: [{ id: DOC, identifier: "T-1", status: "in_progress" }] }),
      [`GET ${WS}/runs/run-1/timeline?limit=200`]: () =>
        Response.json({ run_id: "run-1", items: [{ id: "i1", seq: 1, type: "tool_call" }], has_more: true }),
    });
    const t = parts.parts.transport;
    expect(await t.request("native_task.list", { limit: 100 })).toEqual({
      tasks: [expect.objectContaining({ task_id: DOC, parent_agent_key: "writer" })],
      more: true,
    });
    expect(await t.request("native_task.get", { taskId: DOC })).toMatchObject({ task_id: DOC });
    expect(await t.request("teams.list", {})).toEqual({ teams: [{ id: DOC, name: "Ops" }] });
    expect(await t.request("teams.tasks.list", { teamId: DOC })).toEqual({
      tasks: [expect.objectContaining({ id: DOC, team_id: DOC })],
      more: false,
    });
    expect(await t.request("run.timeline.get", { runId: "run-1", limit: 200 })).toEqual({
      items: [{ id: "i1", seq: 1, item_type: "tool_call", created_at: "" }],
      more: true,
    });
    expect(bff.calls.filter((c) => c.headers.get("idempotency-key") !== null)).toEqual([]);
  });

  it("sends native chat to the authenticated workspace and refuses injected senders", async () => {
    const { bff, parts } = await boot({
      [`POST ${WS}/rooms/send`]: () => Response.json({ replayed: false }),
    });
    const params = { room_id: DOC, body_md: "Hello", client_message_id: "one" };
    const t = parts.parts.transport;
    expect(await t.request("collab.send", params)).toEqual({ replayed: false });
    const calls = bff.calls.length;
    await expect(t.request("collab.send", { ...params, actor_user_id: "other" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls).toHaveLength(calls);
  });

  it("reads the DevBoxes and one box's tasks, and refuses a malformed id before a request", async () => {
    const devboxes = { devboxes: [{ id: DOC, name: "build", state: "sleeping", preset: "small" }], truncated: false };
    const { bff, parts } = await boot({
      [`GET ${WS}/devboxes`]: () => Response.json(devboxes),
      [`GET ${WS}/devboxes/${DOC}/tasks`]: () => Response.json({ tasks: [] }),
    });
    const t = parts.parts.transport;
    expect(await t.request("devboxes.list", {})).toEqual(devboxes);
    expect(await t.request("devboxes.tasks", { devboxId: DOC })).toEqual({ tasks: [] });
    const asked = bff.calls.length;
    for (const devboxId of [undefined, "build", `${DOC}/tasks`])
      await expect(t.request("devboxes.tasks", { devboxId })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls).toHaveLength(asked);
  });

  it("says a DevBox action was not sent when the workspace could not be read first", async () => {
    let posts = 0;
    const lost = new BffTransport(
      new BffClient({
        fetch: async (_url, init) => {
          if (init?.method === "POST") posts++;
          throw new TypeError("offline");
        },
      }),
      {
        workspaceId: () => null,
        ensureWorkspace: () => Promise.reject(new NoAnswerError({ code: "UNAVAILABLE", message: "lost" })),
        getSession: () => ({ status: "signed-in" }),
      },
    );
    const failed = await lost.request("devboxes.stop", { devboxId: DOC, revision: "r1" }).catch((e: unknown) => e);
    expect(relayCodeOf(failed)).toBe("not_sent");
    expect(posts).toBe(0);
    // A lost answer to the action itself stays unknown.
    const sent = new BffTransport(new BffClient({ fetch: () => Promise.reject(new TypeError("offline")) }), {
      workspaceId: () => "ws_1",
      getSession: () => ({ status: "signed-in" }),
    });
    await expect(sent.request("devboxes.stop", { devboxId: DOC, revision: "r1" })).rejects.toMatchObject({ name: "NoAnswerError" });
  });

  it("wakes, sleeps and stops a box with one POST each that follows no redirect", async () => {
    const answer = { devbox: { id: DOC, name: "build", state: "ready", preset: "small", revision: "r2", can_control: true } };
    const { bff, parts } = await boot({
      [`POST ${WS}/devboxes/${DOC}/wake`]: () => Response.json(answer, { status: 202 }),
      [`POST ${WS}/devboxes/${DOC}/sleep`]: () => Response.json(answer),
      [`POST ${WS}/devboxes/${DOC}/stop`]: () => Response.json(answer),
    });
    const t = parts.parts.transport;
    expect(await t.request("devboxes.wake", { devboxId: DOC, revision: "r1" })).toEqual(answer);
    await t.request("devboxes.sleep", { devboxId: DOC, revision: "r1" });
    await t.request("devboxes.stop", { devboxId: DOC, revision: "r1", interruptTasks: true });
    const sent = bff.calls.filter((c) => c.method === "POST" && c.path.includes("/devboxes/"));
    expect(sent.map((c) => [c.path.split("/").at(-1), c.body, c.headers.get("x-dewee-csrf")])).toEqual([
      ["wake", { revision: "r1" }, CSRF],
      ["sleep", { revision: "r1" }, CSRF],
      ["stop", { revision: "r1", interrupt_tasks: true }, CSRF],
    ]);
    const before = bff.calls.length;
    for (const [method, params] of [
      ["devboxes.wake", { devboxId: DOC }],
      ["devboxes.wake", { devboxId: DOC, revision: "r1", interruptTasks: true }],
      ["devboxes.sleep", { devboxId: "../x", revision: "r1" }],
      ["devboxes.stop", { devboxId: DOC, revision: "r1", interruptTasks: "true" }],
    ] as const)
      await expect(t.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls).toHaveLength(before);
  });

  it.each([
    [409, "devbox_changed", undefined, "FAILED_PRECONDITION"],
    [409, "devbox_busy", undefined, "FAILED_PRECONDITION"],
    [409, "devbox_tasks_running", undefined, "FAILED_PRECONDITION"],
    [409, "devbox_capacity", undefined, "FAILED_PRECONDITION"],
    [409, "devbox_not_repeated", undefined, "FAILED_PRECONDITION"],
    [503, "runtime_unavailable", "devbox_result_unknown", "UNAVAILABLE"],
    [503, "runtime_unavailable", "devbox_unavailable", "UNAVAILABLE"],
    [503, "runtime_unavailable", "Pod 7 died", "UNAVAILABLE"],
  ])("hands on a refused DevBox action (%i %s %s) after one request", async (status, code, reason, expected) => {
    const { bff, parts } = await boot({
      [`POST ${WS}/devboxes/${DOC}/stop`]: () =>
        Response.json({ error: { code, message: "m", ...(reason ? { details: { reason, host: "x" } } : {}) } }, { status }),
    });
    const known = reason?.startsWith("devbox_") ? { reason } : {};
    await expect(parts.parts.transport.request("devboxes.stop", { devboxId: DOC, revision: "r1" })).rejects.toMatchObject({
      code: expected,
      details: { relayCode: code, ...known },
    });
    const error = toRpcError(status, { error: { code, details: { reason } } });
    expect((error.details as { reason?: string }).reason).toBe(known.reason);
    expect(bff.calls.filter((c) => c.path.endsWith("/stop"))).toHaveLength(1);
  });

  it("reads devices and their grants, and revokes each as one keyed POST that is never sent again", async () => {
    const devices = { devices: [{ kind: "browser", id: DOC, name: "Chrome", state: "online" }] };
    const { parts, bff } = await boot({
      [`GET ${WS}/devices`]: () => Response.json(devices),
      [`GET ${WS}/devices/grants`]: () => Response.json({ grants: [] }),
      [`POST ${WS}/devices/${DOC}/revoke`]: () => Response.json({ device: { id: DOC, state: "revoked" } }),
      [`POST ${WS}/devices/grants/${DOC}/revoke`]: () => new Response("bad gateway", { status: 502 }),
    });
    const t = parts.parts.transport;
    expect(await t.request("browser.device.list", {})).toEqual(devices);
    expect(await t.request("devices.grants.list", {})).toEqual({ grants: [] });
    expect(await t.request("devices.revoke", { deviceId: DOC, idempotencyKey: RECONNECT_KEY })).toEqual({
      device: { id: DOC, state: "revoked" },
    });
    // An unknown outcome is handed on, never sent again.
    await expect(t.request("devices.grants.revoke", { grantId: DOC, idempotencyKey: RECONNECT_KEY })).rejects.toBeTruthy();
    const sent = bff.calls.filter((c) => c.path.endsWith("/revoke"));
    expect(sent.map((c) => [c.method, c.path, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("idempotency-key")])).toEqual([
      ["POST", `${WS}/devices/${DOC}/revoke`, {}, CSRF, RECONNECT_KEY],
      ["POST", `${WS}/devices/grants/${DOC}/revoke`, {}, CSRF, RECONNECT_KEY],
    ]);
    const before = bff.calls.length;
    for (const [method, params] of [
      ["devices.revoke", { deviceId: "grants", idempotencyKey: RECONNECT_KEY }],
      ["devices.revoke", { deviceId: DOC }],
      ["devices.grants.revoke", { grantId: "../x", idempotencyKey: RECONNECT_KEY }],
      ["devices.grants.revoke", { grantId: DOC, idempotencyKey: "revoke-1" }],
    ] as const)
      await expect(t.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it("sends an agent change once under its key, to the two routes it may use", async () => {
    const key = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const pending = { approval: { status: "pending", approval_id: DOC, decision_deadline: "2099-01-01T00:00:00Z" } };
    const { parts, bff } = await boot({
      [`POST ${WS}/agents`]: () => Response.json(pending, { status: 202 }),
      [`POST ${WS}/agents/helper/tools`]: () => new Response("down", { status: 503 }),
    });
    const t = parts.parts.transport;
    expect(await t.request("agents.create", { body: { name: "Ledger" }, idempotencyKey: key })).toEqual(pending);
    await expect(
      t.request("agents.tools.write", { agentId: "helper", body: { deny_add: ["group:web"] }, idempotencyKey: key }),
    ).rejects.toBeTruthy();
    const sent = bff.calls.filter((c) => c.path.startsWith(`${WS}/agents`) && c.method === "POST");
    expect(sent.map((c) => [c.path, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("idempotency-key")])).toEqual([
      [`${WS}/agents`, { name: "Ledger" }, CSRF, key],
      [`${WS}/agents/helper/tools`, { deny_add: ["group:web"] }, CSRF, key],
    ]);
    const before = bff.calls.length;
    for (const [method, params] of [
      ["agents.create", { body: { name: "Ledger" } }],
      ["agents.create", { body: { name: "Ledger", provider: "x" }, idempotencyKey: key }],
      ["agents.tools.write", { agentId: "../x", body: {}, idempotencyKey: key }],
    ] as const)
      await expect(t.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it("lists the setup cards of a conversation, answers one once, and hands the answer over as an empty turn", async () => {
    const KEY = "agent:helper:app:direct:usr-1-0001";
    let answer: () => Response = () => Response.json({ action: { id: DOC }, replayed: false });
    const { parts, bff } = await boot({
      [`GET ${WS}/actions?session_key=${encodeURIComponent(KEY)}&status=pending`]: () => Response.json({ actions: [] }),
      [`POST ${WS}/actions/${DOC}/respond`]: () => answer(),
      [`POST ${WS}/chat/stream`]: () => answer(),
    });
    const t = parts.parts.transport;
    expect(await t.request("setup.actions.list", { sessionKey: KEY, status: "pending" })).toEqual({ actions: [] });
    const params = { actionId: DOC, response: { selected: ["friendly"] } };
    expect(await t.request("setup.actions.respond", params)).toEqual({ action: { id: DOC }, replayed: false });
    answer = () => new Response("down", { status: 503 });
    // An unknown outcome is handed on, never sent again.
    await expect(t.request("setup.actions.respond", params)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    answer = () =>
      Response.json(
        {
          error: {
            code: "console_required",
            message: "",
            details: { kind: "secret_request", console_url: "https://c.example/x", other: 1 },
          },
        },
        { status: 409 },
      );
    await expect(t.request("setup.actions.respond", params)).rejects.toMatchObject({
      code: "FAILED_PRECONDITION",
      details: { relayCode: "console_required", console_url: "https://c.example/x" },
    });
    // Why an answer was not handed over: only a known reason is passed on.
    const handOver = { agentId: "helper", sessionKey: KEY, message: "", setupActionId: DOC };
    for (const [reason, kept] of [
      ["continuation_sent", "continuation_sent"],
      ["continuation_in_progress", "continuation_in_progress"],
      ["action_closed", "action_closed"],
      ["Ask Bob", undefined],
      [undefined, undefined],
    ]) {
      answer = () => Response.json({ error: { code: "conflict", message: "", details: { reason } } }, { status: 409 });
      const refused = await t.request("chat.send", handOver).catch((e: unknown) => e as RpcError);
      expect(refused).toMatchObject({ code: "SESSION_CONFLICT", details: { relayCode: "conflict" } });
      expect(((refused as RpcError).details as { reason?: string }).reason).toBe(kept);
    }
    const posts = bff.calls.filter((c) => c.method === "POST" && c.path.startsWith(WS));
    expect(posts.map((c) => [c.path, c.body, c.headers.get("x-dewee-csrf")])).toEqual([
      ...Array.from({ length: 3 }, () => [`${WS}/actions/${DOC}/respond`, { response: { selected: ["friendly"] } }, CSRF]),
      ...Array.from({ length: 5 }, () => [
        `${WS}/chat/stream`,
        { agent_key: "helper", session_key: KEY, message: "", setup_action_id: DOC },
        CSRF,
      ]),
    ]);
    const before = bff.calls.length;
    for (const [method, bad] of [
      ["setup.actions.list", {}],
      ["setup.actions.respond", { actionId: "x", response: {} }],
      ["setup.actions.respond", { actionId: DOC, response: { secret: "x" } }],
      ["chat.send", { agentId: "helper", sessionKey: KEY, message: "" }],
      ["chat.send", { agentId: "helper", message: "", setupActionId: DOC }],
    ] as const)
      await expect(t.request(method, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  describe("interaction cases", () => {
    const CASE = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
    const wire = (over: Record<string, unknown> = {}) => ({
      id: CASE,
      code: "IC-1",
      kind: "approval",
      state: "pending",
      agent_name: "Billing agent",
      action_kind: "invoice.send",
      action_hash: "ah-1",
      action_summary: "Send the invoice",
      action_facts: [{ label: "Recipient", value: "billing@acme.example" }],
      can_decide: true,
      created_at: "2026-12-17T00:00:00Z",
      ...over,
    });

    it("lists the shown kinds' pending cases, one read per kind, without a takeover or an exec approval twice", async () => {
      const { parts, bff } = await boot({
        [`GET ${WS}/interactions?kind=approval&state=pending&limit=100`]: () =>
          Response.json({ cases: [wire(), wire({ id: DOC, action_kind: "exec.command" })], next_cursor: "n1" }),
        [`GET ${WS}/interactions?kind=consultation&state=pending&limit=100`]: () =>
          Response.json({ cases: [wire({ id: "7e2b4c6d-8f0a-4b1c-9d2e-3f4a5b6c7d8e", kind: "takeover" })] }),
      });
      const listed = (await parts.parts.transport.request("interaction.list", {})) as {
        cases: Array<Record<string, unknown>>;
        more: boolean;
      };
      expect(listed.cases.map((c) => [c.id, c.kind, c.actionSummary, c.actionHash])).toEqual([
        [CASE, "approval", "Send the invoice", "ah-1"],
      ]);
      expect(listed.more).toBe(true);
      const reads = bff.calls.filter((c) => c.path.includes("/interactions")).map((c) => [c.method, c.path]);
      expect(reads.sort()).toEqual([
        ["GET", `${WS}/interactions?kind=approval&state=pending&limit=100`],
        ["GET", `${WS}/interactions?kind=consultation&state=pending&limit=100`],
      ]);
    });

    it("reads one case and resolves it as one keyed POST, keeping a conflict's reason and case", async () => {
      let answer = () => Response.json({ case: wire({ state: "responded", response: "Hanoi" }) });
      const { parts, bff } = await boot({
        [`GET ${WS}/interactions/${CASE}`]: () => Response.json({ case: wire() }),
        [`POST ${WS}/interactions/${CASE}/resolve`]: () => answer(),
      });
      const t = parts.parts.transport;
      expect(await t.request("interaction.get", { caseId: CASE })).toMatchObject({ case: { id: CASE, state: "pending" } });
      const params = { caseId: CASE, decision: "respond", expectedActionHash: "ah-1", response: " Hanoi ", idempotencyKey: RECONNECT_KEY };
      expect(await t.request("interaction.resolve", params)).toMatchObject({ resolved: true, case: { state: "responded" } });
      const sent = bff.calls.filter((c) => c.path.endsWith("/resolve"));
      expect(sent.map((c) => [c.method, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("idempotency-key")])).toEqual([
        ["POST", { decision: "respond", expected_action_hash: "ah-1", response: "Hanoi" }, CSRF, RECONNECT_KEY],
      ]);
      answer = () =>
        Response.json(
          {
            error: { code: "interaction_conflict", message: "Taken.", details: { reason: "already_resolved" } },
            case: wire({ state: "denied" }),
          },
          { status: 409 },
        );
      await expect(t.request("interaction.resolve", params)).rejects.toMatchObject({
        code: "FAILED_PRECONDITION",
        details: { relayCode: "interaction_conflict", reason: "already_resolved", case: { id: CASE, state: "denied" } },
      });
      // The server's text is never a reason.
      answer = () =>
        Response.json({ error: { code: "interaction_conflict", message: "", details: { reason: "Someone did" } } }, { status: 409 });
      const unknown = (await t.request("interaction.resolve", params).catch((e: unknown) => e)) as { details?: Record<string, unknown> };
      expect(unknown.details).toEqual({ relayCode: "interaction_conflict" });
      // A refusal names who may decide only by a reason this app knows.
      answer = () =>
        Response.json(
          { error: { code: "interaction_forbidden", message: "No.", details: { reason: "approver_not_authorized" } } },
          { status: 403 },
        );
      await expect(t.request("interaction.resolve", params)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: { relayCode: "interaction_forbidden", reason: "approver_not_authorized" },
      });
    });

    it.each([
      ["interaction.get", { caseId: "not-a-uuid" }],
      ["interaction.resolve", { caseId: CASE, decision: "approve", expectedActionHash: "h" }],
      ["interaction.resolve", { caseId: CASE, decision: "ask_more", expectedActionHash: "h", idempotencyKey: RECONNECT_KEY }],
      ["interaction.resolve", { caseId: CASE, decision: "approve", expectedActionHash: "", idempotencyKey: RECONNECT_KEY }],
      ["interaction.resolve", { caseId: CASE, decision: "respond", expectedActionHash: "h", idempotencyKey: RECONNECT_KEY }],
      ["interaction.resolve", { caseId: "x", decision: "deny", expectedActionHash: "h", idempotencyKey: RECONNECT_KEY }],
    ] as const)("refuses %s with %j before any request", async (method, params) => {
      const { parts, bff } = await boot({});
      const before = bff.calls.length;
      await expect(parts.parts.transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(bff.calls.length).toBe(before);
    });
  });

  describe("task stop and team task review", () => {
    const WS = "/bff/api/workspaces/ws_1";
    const REVIEW = `${WS}/teams/${DOC}/tasks/${DOC}`;
    const team = (status: string) => ({ id: DOC, subject: "Report", status });

    it("sends each as one keyed POST, and says a review applied only when the task shows it", async () => {
      const { parts, bff } = await boot({
        [`POST ${WS}/tasks/${DOC}/stop`]: () => Response.json({ task: { id: DOC, subject: "Mine", status: "cancelled" } }),
        [`POST ${REVIEW}/approve`]: () => Response.json({ task: team("completed") }),
        // A replayed key answers 200 with the task as it is now.
        [`POST ${REVIEW}/reject`]: () => Response.json({ task: team("in_review") }),
      });
      const t = parts.parts.transport;
      const key = { idempotencyKey: RECONNECT_KEY };
      expect(await t.request("native_task.stop", { taskId: DOC, ...key })).toMatchObject({ status: "cancelled" });
      const ids = { teamId: DOC, taskId: DOC, ...key };
      expect(await t.request("teams.tasks.approve", { ...ids, comment: " ok " })).toMatchObject({
        reviewed: true,
        task: { id: DOC, team_id: DOC, status: "completed" },
      });
      expect(await t.request("teams.tasks.reject", ids)).toMatchObject({ reviewed: false, task: { status: "in_review" } });
      const sent = bff.calls.filter((c) => c.method === "POST" && c.path.startsWith(WS));
      expect(sent.map((c) => [c.path, c.body, c.headers.get("x-dewee-csrf"), c.headers.get("idempotency-key")])).toEqual([
        [`${WS}/tasks/${DOC}/stop`, {}, CSRF, RECONNECT_KEY],
        [`${REVIEW}/approve`, { comment: "ok" }, CSRF, RECONNECT_KEY],
        [`${REVIEW}/reject`, {}, CSRF, RECONNECT_KEY],
      ]);
    });

    it("keeps a closed review's known reason and its task, never the server's own words", async () => {
      let reason = "retry_budget_exhausted";
      const { parts } = await boot({
        [`POST ${REVIEW}/approve`]: () =>
          Response.json({ error: { code: "action_closed", message: "Text", details: { reason, task: team("failed") } } }, { status: 409 }),
      });
      const ask = () =>
        parts.parts.transport
          .request("teams.tasks.approve", { teamId: DOC, taskId: DOC, idempotencyKey: RECONNECT_KEY })
          .catch((e: unknown) => e) as Promise<RpcError>;
      expect(await ask()).toMatchObject({
        code: "FAILED_PRECONDITION",
        details: { relayCode: "action_closed", reason: "retry_budget_exhausted", task: { status: "failed" } },
      });
      reason = "Someone did";
      expect((await ask()).details).toEqual({ relayCode: "action_closed", task: team("failed") });
    });

    it.each([
      ["native_task.stop", { taskId: DOC }],
      ["native_task.stop", { taskId: "x", idempotencyKey: RECONNECT_KEY }],
      ["teams.tasks.approve", { teamId: DOC, taskId: DOC }],
      ["teams.tasks.approve", { teamId: DOC, taskId: DOC, reason: "x", idempotencyKey: RECONNECT_KEY }],
      ["teams.tasks.reject", { teamId: DOC, taskId: DOC, reason: "a".repeat(2001), idempotencyKey: RECONNECT_KEY }],
      ["teams.tasks.reject", { teamId: "../x", taskId: DOC, idempotencyKey: RECONNECT_KEY }],
    ] as const)("refuses %s with bad params before any request", async (method, params) => {
      const { parts, bff } = await boot({});
      const before = bff.calls.length;
      await expect(parts.parts.transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(bff.calls.length).toBe(before);
    });
  });

  it("hands a refused link to the screen as handoff_refused, and maps a link that is not https to a refused link", async () => {
    let answer = () => Response.json({ error: { code: "handoff_refused", message: "No." } }, { status: 502 });
    const { parts } = await boot({ [`POST ${RECONNECT}`]: () => answer() });
    const t = parts.parts.transport;
    const params = { connectorId: MCP, idempotencyKey: RECONNECT_KEY };
    await expect(t.request("connectors.reconnect", params)).rejects.toMatchObject({ details: { relayCode: "handoff_refused" } });
    answer = () => Response.json({ handoff_url: "http://dewee.example/x", expires_at: "t" });
    expect(await t.request("connectors.reconnect", params)).toEqual({ linkRefused: true });
  });

  it.each([
    ["activity.list", { outcome: "allowed" }],
    ["activity.list", { outcome: "" }],
    ["activity.list", { cursor: "a=b" }],
    ["activity.list", { cursor: "a".repeat(201) }],
    ["installed.list", {}],
    ["installed.list", { kind: "plugin" }],
    ["installed.list", { kind: "skill&kind=package" }],
  ] as const)("refuses %s with %j before any request", async (method, params) => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    await expect(parts.parts.transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it.each([
    [403, "forbidden", "denied"],
    [403, "scope_required", "denied"],
    [404, "client_unavailable", "unavailable"],
  ])("hands an activity or connectors read's %i %s to the screen as %s, without a retry", async (status, code, kind) => {
    const refuse = () => Response.json({ error: { code, message: "No." } }, { status });
    const { parts, bff } = await boot({
      [`GET ${ACTIVITY}?limit=50`]: refuse,
      [`GET ${CONNECTORS}`]: refuse,
      [`GET ${INSTALLED}?kind=package`]: refuse,
    });
    for (const [method, params, path] of [
      ["activity.list", undefined, `${ACTIVITY}?limit=50`],
      ["connectors.list", undefined, CONNECTORS],
      ["installed.list", { kind: "package" }, `${INSTALLED}?kind=package`],
    ] as const) {
      const err = await parts.parts.transport.request(method, params).catch((e: unknown) => e);
      expect(classifyError(err, { operation: "read" }), method).toMatchObject({ kind, retryable: false });
      expect(err).toMatchObject({ details: { relayCode: code } });
      expect(bff.calls.filter((c) => c.path === path)).toHaveLength(1);
    }
  });

  const TRACES = "/bff/api/workspaces/ws_1/traces";

  it("reads the trace behind an activity row as one GET of its id, mapped for the trace view", async () => {
    const span = { id: "s1", type: "tool", name: "<b>sheets</b>", status: "ok", started_at: "2026-12-12T09:16:02Z", duration_ms: 0 };
    const { parts, bff } = await boot({
      [`GET ${TRACES}/${DOC}`]: () =>
        Response.json({
          trace: {
            id: DOC,
            name: "Run",
            status: "completed",
            ended_at: null,
            tokens: { input: 1, output: 2 },
            cost: 0,
            spans: [span, { id: 2 }],
          },
        }),
      [`GET ${TRACES}/${DOC.toUpperCase()}`]: () => Response.json({ trace: { id: DOC, spans: [] } }),
    });
    const t = parts.parts.transport;
    expect(await t.request("activity.trace.get", { traceId: DOC })).toEqual({
      trace: {
        id: DOC,
        name: "Run",
        status: "completed",
        tokens: { input: 1, output: 2 },
        cost: 0,
        spans: [{ id: "s1", type: "tool", name: "<b>sheets</b>", status: "ok", startedAt: "2026-12-12T09:16:02Z", durationMs: 0 }, null],
      },
    });
    expect(await t.request("activity.trace.get", { traceId: DOC.toUpperCase() })).toEqual({ trace: { id: DOC, spans: [] } });
    expect(bff.calls.filter((c) => c.path.startsWith(TRACES)).map((c) => [c.method, c.path])).toEqual([
      ["GET", `${TRACES}/${DOC}`],
      ["GET", `${TRACES}/${DOC.toUpperCase()}`],
    ]);
  });

  it.each([
    undefined,
    {},
    { traceId: "" },
    { traceId: 5 },
    { traceId: ` ${DOC}` },
    { traceId: `${DOC} ` },
    { traceId: `\u3000${DOC}` },
    { traceId: `\uFEFF${DOC}` },
    { traceId: `${DOC}\n` },
    { traceId: `${DOC}/spans` },
    { traceId: `../${DOC}` },
    { traceId: DOC.replace("-", "%2D") },
  ])("refuses a trace read of %j before any request", async (params) => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    await expect(parts.parts.transport.request("activity.trace.get", params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bff.calls.length).toBe(before);
  });

  it.each([
    [403, "forbidden", "denied"],
    [403, "scope_required", "denied"],
    [404, "not_found", "not-found"],
    [404, "client_unavailable", "unavailable"],
  ])("hands a trace read's %i %s to the screen as %s, without a retry", async (status, code, kind) => {
    const { parts, bff } = await boot({ [`GET ${TRACES}/${DOC}`]: () => Response.json({ error: { code, message: "No." } }, { status }) });
    const err = await parts.parts.transport.request("activity.trace.get", { traceId: DOC }).catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind, retryable: false });
    expect(err).toMatchObject({ details: { relayCode: code } });
    expect(bff.calls.filter((c) => c.path === `${TRACES}/${DOC}`)).toHaveLength(1);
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

const memoryStorage = () => {
  const data = new Map<string, string>();
  return { data, get: (k: string) => data.get(k) ?? null, set: (k: string, v: string) => void data.set(k, v) };
};

const threeWorkspaces = () =>
  Response.json({
    workspaces: [
      { id: "ws_1", name: "Acme", status: "active" },
      { id: "ws_2", name: "Beta", status: "ready" },
      { id: "ws_3", name: "Gone", status: "suspended" },
    ],
  });

describe("workspace switching", () => {
  it("lists every workspace the member can open and switches between them", async () => {
    const storage = memoryStorage();
    const { parts, bff } = await boot({ "GET /bff/api/workspaces": threeWorkspaces }, { storage });
    const adapter = parts.adapter;
    expect(adapter.listWorkspaces()).toEqual([
      { id: "ws_1", name: "Acme" },
      { id: "ws_2", name: "Beta" },
    ]);
    const order: string[] = [];
    parts.parts.transport.onState((s) => order.push(`transport:${s}`));
    adapter.subscribe(() => order.push(`workspace:${adapter.workspaceId()}`));
    expect(await adapter.switchWorkspace("ws_2")).toEqual({ id: "ws_2", name: "Beta" });
    expect(adapter.workspaceId()).toBe("ws_2");
    expect(order).toEqual(["workspace:ws_2"]);
    // Requests now go to the chosen workspace.
    await parts.parts.transport.request("agents.list").catch(() => undefined);
    expect(bff.calls.filter((c) => c.path.endsWith("/agents")).at(-1)?.path).toBe("/bff/api/workspaces/ws_2/agents");
    // The choice is remembered for this person on this server.
    expect([...storage.data.entries()]).toEqual([["dewee.web.workspace:issuer.example:u_1", "ws_2"]]);
  });

  it("reads the capabilities of the workspace switched to, never showing the previous one's", async () => {
    let releaseBeta: () => void = () => {};
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces": threeWorkspaces,
      "GET /bff/api/workspaces/ws_2/capabilities": () =>
        new Promise<Response>((resolve) => {
          releaseBeta = () => resolve(Response.json({ features: { chat: { state: "off", reason: "client_unavailable" } } }));
        }),
    });
    const caps = parts.parts.capabilities;
    await vi.waitFor(() => expect(caps.get("chat")).toBe("live"));
    const seen: string[] = [];
    // Listeners hear of the switch with the previous workspace's map already gone.
    parts.adapter.subscribe(() => seen.push(`${parts.adapter.workspaceId()}:${caps.get("chat")}:${caps.reason?.("chat")}`));
    await parts.adapter.switchWorkspace("ws_2");
    expect(seen).toEqual(["ws_2:gated:pending"]);
    await vi.waitFor(() => expect(bff.calls.some((c) => c.path === "/bff/api/workspaces/ws_2/capabilities")).toBe(true));
    releaseBeta();
    await vi.waitFor(() => expect(caps.reason?.("chat")).toBe("off"));
    expect(caps.get("chat")).toBe("gated");
  });

  it.each<[string, () => Response, string | undefined]>([
    ["an older server's 404 page", () => new Response("<html>", { status: 404, headers: { "content-type": "text/html" } }), undefined],
    [
      "the Worker's answer for an older server's page",
      () => Response.json({ error: { code: "client_api_unavailable", message: "" } }, { status: 404 }),
      undefined,
    ],
    ["a success answer that is a page", () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }), undefined],
    [
      "a JSON body cut off",
      () => new Response('{"features": ', { status: 200, headers: { "content-type": "application/json" } }),
      "unreachable",
    ],
    ["an empty success answer", () => new Response(null, { status: 200 }), "unreachable"],
    ["a lost membership", () => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 }), "no-access"],
    [
      "an inactive workspace",
      () => Response.json({ error: { code: "workspace_inactive", message: "" } }, { status: 403 }),
      "workspace-inactive",
    ],
    ["a server error", () => Response.json({ error: { code: "upstream_unavailable", message: "" } }, { status: 503 }), "unreachable"],
    ["the flag off", () => Response.json({ error: { code: "client_unavailable", message: "" } }, { status: 404 }), "off"],
  ])("reads %s from the capability route as the server answered it", async (_case, route, reason) => {
    const { parts } = await boot({ "GET /bff/api/workspaces/ws_1/capabilities": route });
    const caps = parts.parts.capabilities;
    await vi.waitFor(() => expect(caps.reason?.("chat")).not.toBe("pending"));
    // A missing route keeps today's chat and nothing else; any other failure keeps it off and says why.
    expect([caps.get("chat"), caps.reason?.("chat")]).toEqual(reason ? ["gated", reason] : ["live", undefined]);
    expect(caps.get("approvals")).toBe("gated");
  });

  it("drops the map on sign-out and keeps a route's refusal over a cached on, reading again", async () => {
    let chat = "on";
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces/ws_1/capabilities": () => Response.json({ features: { chat: { state: chat } } }),
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ error: { code: "forbidden", message: "No" } }, { status: 403 }),
      "POST /bff/auth/logout": () => Response.json({ signedOut: true, revoked: true }),
    });
    const caps = parts.parts.capabilities;
    await vi.waitFor(() => expect(caps.get("chat")).toBe("live"));
    chat = "forbidden";
    const reads = () => bff.calls.filter((c) => c.path.endsWith("/capabilities")).length;
    const before = reads();
    await expect(parts.parts.transport.request("agents.list")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(reads()).toBe(before + 1);
    await vi.waitFor(() => expect(caps.reason?.("chat")).toBe("forbidden"));
    await parts.adapter.signOut("u_1", new AbortController().signal);
    expect([caps.get("chat"), caps.reason?.("chat")]).toEqual(["gated", "signed-out"]);
  });

  it("opens the remembered workspace next time, unless it is no longer open", async () => {
    const storage = memoryStorage();
    storage.set("dewee.web.workspace:issuer.example:u_1", "ws_2");
    const again = await boot({ "GET /bff/api/workspaces": threeWorkspaces }, { storage });
    expect(again.parts.adapter.workspaceId()).toBe("ws_2");
    storage.set("dewee.web.workspace:issuer.example:u_1", "ws_3");
    const stale = await boot({ "GET /bff/api/workspaces": threeWorkspaces }, { storage });
    expect(stale.parts.adapter.workspaceId()).toBe("ws_1");
  });

  it("refuses a workspace the server no longer lists, and keeps the current one", async () => {
    let list = threeWorkspaces;
    const { parts } = await boot({ "GET /bff/api/workspaces": () => list() });
    list = () => Response.json({ workspaces: [{ id: "ws_1", name: "Acme", status: "active" }] });
    await expect(parts.adapter.switchWorkspace("ws_2")).rejects.toBeInstanceOf(WorkspaceSwitchRefused);
    await expect(parts.adapter.switchWorkspace("ws_3")).rejects.toBeInstanceOf(WorkspaceSwitchRefused);
    expect(parts.adapter.workspaceId()).toBe("ws_1");
    expect(parts.adapter.listWorkspaces()).toEqual([{ id: "ws_1", name: "Acme" }]);
  });

  it("throws a non-refusal error when the list cannot be read, without switching", async () => {
    let fail = false;
    const { parts } = await boot({
      "GET /bff/api/workspaces": () => (fail ? Response.json({ error: { code: "internal" } }, { status: 503 }) : threeWorkspaces()),
    });
    fail = true;
    const err = await parts.adapter.switchWorkspace("ws_2").catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(WorkspaceSwitchRefused);
    expect(err).toBeInstanceOf(WorkspaceSwitchIncomplete);
    expect(classifyError((err as Error).cause).kind).toBe("unavailable");
    expect(parts.adapter.workspaceId()).toBe("ws_1");
  });

  it("reads the list fresh on start-up and before a switch, and from the BFF cache otherwise", async () => {
    let calls = 0;
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces": () => {
        calls += 1;
        return calls === 1 ? Response.json({ error: { code: "internal" } }, { status: 503 }) : threeWorkspaces();
      },
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [] }),
    });
    await parts.parts.transport.request("agents.list");
    await parts.adapter.switchWorkspace("ws_2");
    expect(
      bff.calls.filter((c) => c.path.startsWith("/bff/api/workspaces?") || c.path === "/bff/api/workspaces").map((c) => c.path),
    ).toEqual(["/bff/api/workspaces?fresh=1", "/bff/api/workspaces", "/bff/api/workspaces?fresh=1"]);
  });

  it("reads the workspace again on first use when start-up could not", async () => {
    let calls = 0;
    const { parts } = await boot({
      "GET /bff/api/workspaces": () => {
        calls += 1;
        return calls === 1 ? Response.json({ error: { code: "internal" } }, { status: 503 }) : threeWorkspaces();
      },
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [] }),
    });
    expect(parts.adapter.getSession().status).toBe("signed-in");
    expect(parts.adapter.workspaceId()).toBeNull();
    expect(await parts.parts.transport.request("agents.list")).toEqual({ agents: [] });
    expect(parts.adapter.workspaceId()).toBe("ws_1");
  });
});

describe("throttled session reads", () => {
  it("reads a 429 from the BFF as a retryable rate limit with its wait, and keeps the session", async () => {
    const { parts } = await boot({
      "GET /bff/api/workspaces/ws_1/agents": () =>
        Response.json(
          { error: { code: "rate_limited", message: "Too many requests.", retry_after_seconds: 60 } },
          { status: 429, headers: { "retry-after": "60" } },
        ),
    });
    const err = await parts.parts.transport.request("agents.list").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).retryAfterMs).toBe(60_000);
    expect(classifyError(err)).toMatchObject({ kind: "rate-limited", retryable: true });
    expect(parts.adapter.getSession().status).toBe("signed-in");
  });
});

describe("no open workspace", () => {
  const none = () => Response.json({ workspaces: [] });
  const listReads = (calls: Call[]) =>
    calls.filter((c) => c.path === "/bff/api/workspaces" || c.path === "/bff/api/workspaces?fresh=1").map((c) => c.path);

  /**
   * A member whose workspace is still being set up: start-up finds none, and the BFF keeps
   * answering "none" from its short cache until a fresh read asks the server again.
   */
  async function waitingMember() {
    let ready = false;
    const booted = await boot({
      "GET /bff/api/workspaces": (call) => (ready && call.path.endsWith("?fresh=1") ? threeWorkspaces() : none()),
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ agents: [] }),
    });
    return { ...booted, open: () => (ready = true) };
  }

  it("is a retryable failure, so the screen offers Retry rather than a dead end", async () => {
    const { parts } = await waitingMember();
    const err = await parts.parts.transport.request("agents.list").catch((e: unknown) => e);
    expect((err as RpcError).details).toEqual({ relayCode: "no_workspace" });
    expect(classifyError(err)).toMatchObject({ kind: "not-found", retryable: true });
    // This client wrote it, so screens explain it in the person's language, not in its English.
    expect(clientReasonOf(err)).toBe("no-workspace");
  });

  it("reads from the BFF cache on automatic retries, and past it when the request is fresh", async () => {
    const { parts, bff, open } = await waitingMember();
    open();
    // Automatic reads (first load, background retry) take the cached "none".
    await expect(parts.parts.transport.request("agents.list")).rejects.toMatchObject({ details: { relayCode: "no_workspace" } });
    await expect(parts.parts.transport.request("agents.list", undefined, { fresh: false })).rejects.toMatchObject({
      details: { relayCode: "no_workspace" },
    });
    expect(listReads(bff.calls)).toEqual(["/bff/api/workspaces?fresh=1", "/bff/api/workspaces", "/bff/api/workspaces"]);
    // A Try again press asks for a fresh read: the server is asked again and the workspace now ready opens.
    expect(await parts.parts.transport.request("agents.list", undefined, { fresh: true })).toEqual({ agents: [] });
    expect(listReads(bff.calls).at(-1)).toBe("/bff/api/workspaces?fresh=1");
    expect(parts.adapter.workspaceId()).toBe("ws_1");
  });

  it("does not let a pressed Retry join an automatic read already waiting on the cache", async () => {
    const { parts, bff, open } = await waitingMember();
    open();
    const automatic = parts.adapter.ensureWorkspace();
    const pressedRead = parts.adapter.ensureWorkspace(true);
    // A second press joins the fresh read in flight instead of starting another.
    const again = parts.adapter.ensureWorkspace(true);
    expect(await pressedRead).toBe("ws_1");
    expect(await again).toBe("ws_1");
    await automatic;
    expect(listReads(bff.calls)).toEqual(["/bff/api/workspaces?fresh=1", "/bff/api/workspaces", "/bff/api/workspaces?fresh=1"]);
    expect(parts.adapter.workspaceId()).toBe("ws_1");
  });

  it("reports a list that cannot be read as that failure, not as no workspace", async () => {
    let fail = false;
    const { parts } = await boot({
      "GET /bff/api/workspaces": () => (fail ? Response.json({ error: { code: "internal" } }, { status: 503 }) : none()),
    });
    // The capability read found no workspace first; the request below reads the list on its own.
    await vi.waitFor(() => expect(parts.parts.capabilities.reason?.("chat")).toBe("no-workspace"));
    fail = true;
    const err = await parts.parts.transport.request("agents.list").catch((e: unknown) => e);
    expect((err as RpcError).details).not.toEqual({ relayCode: "no_workspace" });
    expect(classifyError(err)).toMatchObject({ kind: "unavailable", retryable: true });
  });
});

describe("new conversations", () => {
  it("starts one with a send that names no conversation, and answers the key the server made", async () => {
    const sse = [
      'event: chat.started\ndata: {"run_id":"r1","session_key":"agent:super-agent:app:direct:u1-x","agent_key":"super-agent"}\n\n',
      'event: message.completed\ndata: {"message":{"role":"assistant","content":"Hello"}}\n\n',
    ].join("");
    const { parts, bff } = await boot({
      "POST /bff/api/workspaces/ws_1/chat/stream": () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    });
    const events: { type: string; sessionKey?: string }[] = [];
    parts.parts.transport.subscribe("agent", (e) => events.push(e as (typeof events)[number]));
    const sent = await parts.parts.transport.request("chat.send", { agentId: "super-agent", message: "Hi", stream: true });
    expect(sent).toEqual({ runId: "r1", sessionKey: "agent:super-agent:app:direct:u1-x" });
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("run.completed"));
    expect(events.every((e) => e.sessionKey === "agent:super-agent:app:direct:u1-x")).toBe(true);
    // No key is sent: the server makes the conversation.
    const call = bff.calls.find((c) => c.path.endsWith("/chat/stream"))!;
    expect(call.body).toEqual({ agent_key: "super-agent", message: "Hi" });
  });

  it("leaves the outcome unknown when the server names the new conversation outside the key rule", async () => {
    const { parts } = await boot({
      "POST /bff/api/workspaces/ws_1/chat/stream": () =>
        new Response('event: chat.started\ndata: {"run_id":"r1","session_key":"../other"}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const error = await parts.parts.transport.request("chat.send", { agentId: "super-agent", message: "Hi" }).catch((e: unknown) => e);
    expect(clientReasonOf(error)).toBe("unexpected-answer");
  });

  it("keeps team rooms gated: a new conversation is not a room", async () => {
    const { parts } = await boot({});
    expect(parts.parts.capabilities.get("rooms")).toBe("gated");
  });
});

describe("failures this client writes", () => {
  it("names each by its reason, so screens never show the client's English", async () => {
    const { parts } = await boot({ "GET /bff/api/workspaces/ws_1/agents": () => new Response("<html>", { status: 200 }) });
    const unreadable = await parts.parts.transport.request("agents.list").catch((e: unknown) => e);
    expect(unreadable).toMatchObject({ code: "UNAVAILABLE" });
    expect(clientReasonOf(unreadable)).toBe("unexpected-answer");
    const unknownMethod = await parts.parts.transport.request("skills.list").catch((e: unknown) => e);
    expect(clientReasonOf(unknownMethod)).toBe("not-on-web");
    const incomplete = await parts.parts.transport.request("chat.history", {}).catch((e: unknown) => e);
    expect(clientReasonOf(incomplete)).toBe("incomplete-request");
  });
});

describe("session ended notice", () => {
  it("asks to sign in again when a session ends on its own, and returns to the same page", async () => {
    const notify = vi.fn();
    const { parts, nav: n } = await boot(
      { "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ error: { code: "session_ended", message: "" } }, { status: 401 }) },
      { notify },
    );
    await parts.parts.transport.request("agents.list").catch(() => undefined);
    expect(notify).toHaveBeenCalledExactlyOnceWith("session_ended");
    expect(parts.adapter.getSession().status).toBe("signed-out");
    // Signing in again leaves for the BFF with the page the user was on.
    const server = await parts.adapter.discover(ISSUER, "cloud", new AbortController().signal);
    void parts.adapter.begin(server, { signal: new AbortController().signal, onWaiting: () => {} });
    expect(n.assign).toHaveBeenCalledWith("/bff/auth/login?return_to=%2Fchat%3Fx%3D1");
  });

  it("says nothing when the user signs out, even if the session was already gone", async () => {
    const notify = vi.fn();
    const { parts } = await boot(
      { "POST /bff/auth/logout": () => Response.json({ error: { code: "session_ended", message: "" } }, { status: 401 }) },
      { notify },
    );
    await parts.adapter.signOut("u_1", new AbortController().signal).catch(() => undefined);
    expect(parts.adapter.getSession().status).toBe("signed-out");
    expect(notify).not.toHaveBeenCalled();
  });
});

/**
 * The relay's history follow log as the upstream serves it: entries indexed from 0, a read
 * of `[cursor, cursor + limit)`, `next_cursor` at its end, and `reset` for a cursor past the
 * end (which is how the transport learns the length). `hidden` entries are server-written.
 */
function followLog(length: number, hidden: (i: number) => boolean = () => false) {
  const reads: Array<{ cursor: string; limit: number }> = [];
  const route = (c: Call) => {
    const { cursor, limit } = c.body as { cursor: string; limit: number };
    reads.push({ cursor, limit });
    const start = Number(cursor);
    if (start > length) return Response.json({ cursor, next_cursor: String(length), reset: true, messages: [] });
    const end = Math.min(start + limit, length);
    const messages = Array.from({ length: end - start }, (_, k) => {
      const i = start + k;
      return {
        id: `m${i}`,
        role: i % 2 ? "assistant" : "user",
        content: `#${i}`,
        created_at: "t",
        ...(hidden(i) ? { injected: true } : {}),
      };
    });
    return Response.json({ cursor, next_cursor: String(end), reset: false, messages });
  };
  return { route, reads };
}

const ids = (page: unknown) => (page as { messages: { id: string }[] }).messages.map((m) => m.id);
const HISTORY = "POST /bff/api/workspaces/ws_1/chat/history";
const PROBE = { cursor: "999999999", limit: 1 };

describe("history paging", () => {
  const read = async (length: number, params: Record<string, unknown>, hidden?: (i: number) => boolean) => {
    const log = followLog(length, hidden);
    const { parts } = await boot({ [HISTORY]: log.route });
    const page = (await parts.parts.transport.request("chat.history", { agentId: "super-agent", sessionKey: "k", ...params })) as {
      messages: { id: string }[];
      before?: string;
      reset?: boolean;
    };
    return { page, reads: log.reads };
  };

  it("offers a position to read older messages only when the newest page does not start the log", async () => {
    const exact = await read(200, {});
    expect(exact.reads).toEqual([PROBE, { cursor: "0", limit: 200 }]);
    expect(exact.page.before).toBeUndefined();
    expect(exact.page.messages).toHaveLength(200);

    const oneMore = await read(201, {});
    expect(oneMore.reads.at(-1)).toEqual({ cursor: "1", limit: 200 });
    expect(oneMore.page.before).toBe("1");
    expect(ids(oneMore.page)[0]).toBe("m1");

    const empty = await read(0, {});
    expect(empty.page).toEqual({ messages: [] });
  });

  it("reads the page right before a position, never overlapping what is shown", async () => {
    const deep = await read(450, { before: "250" });
    expect(deep.reads).toEqual([{ cursor: "50", limit: 200 }]);
    expect(deep.page.before).toBe("50");
    expect(ids(deep.page)).toEqual(Array.from({ length: 200 }, (_, k) => `m${50 + k}`));

    // Fewer than a page left: read exactly up to the position, and offer nothing older.
    const near = await read(450, { before: "150" });
    expect(near.reads).toEqual([{ cursor: "0", limit: 150 }]);
    expect(near.page.before).toBeUndefined();
    expect(ids(near.page).at(-1)).toBe("m149");

    const start = await read(450, { before: "1" });
    expect(start.reads).toEqual([{ cursor: "0", limit: 1 }]);
    expect(ids(start.page)).toEqual(["m0"]);

    // At the start already: nothing to read.
    const none = await read(450, { before: "0" });
    expect(none.reads).toEqual([]);
    expect(none.page).toEqual({ messages: [] });
  });

  it("keeps reading back past pages that show nothing, within a bound", async () => {
    // Entries 400 to 599 are all server-written: the read moves on to 200 to 399.
    const skipped = await read(800, { before: "600" }, (i) => i >= 400 && i < 600);
    expect(skipped.reads).toEqual([
      { cursor: "400", limit: 200 },
      { cursor: "200", limit: 200 },
    ]);
    expect(skipped.page.before).toBe("200");
    expect(ids(skipped.page)[0]).toBe("m200");

    // Nothing shows anywhere: it stops after five reads and still offers what lies further back.
    const bounded = await read(2000, { before: "2000" }, () => true);
    expect(bounded.reads).toHaveLength(5);
    expect(bounded.page).toEqual({ messages: [], before: "1000" });

    // Nothing shows down to the start: no position is offered.
    const all = await read(300, { before: "300" }, () => true);
    expect(all.reads).toHaveLength(2);
    expect(all.page).toEqual({ messages: [] });
  });

  it("reports a reset log instead of an empty older page", async () => {
    const gone = await read(100, { before: "350" });
    expect(gone.page).toEqual({ messages: [], reset: true });
  });

  it("reads from a kept start to the newest message, a page at a time", async () => {
    const kept = await read(650, { since: "100" });
    expect(kept.reads).toEqual([PROBE, { cursor: "100", limit: 200 }, { cursor: "300", limit: 200 }, { cursor: "500", limit: 200 }]);
    expect(kept.page.before).toBe("100");
    expect(kept.page.messages).toHaveLength(550);
    expect(ids(kept.page).at(-1)).toBe("m649");
    expect(kept.page.reset).toBeUndefined();

    const atEnd = await read(300, { since: "300" });
    expect(atEnd.page).toEqual({ messages: [], before: "300" });
  });

  it("falls back to the newest page and says the log was reset when the kept start is past its end", async () => {
    const reset = await read(250, { since: "400" });
    expect(reset.reads).toEqual([PROBE, { cursor: "50", limit: 200 }]);
    expect(reset.page).toMatchObject({ before: "50", reset: true });
    expect(ids(reset.page)[0]).toBe("m50");
  });

  it("does not trust a log length it cannot read", async () => {
    const { parts } = await boot({
      [HISTORY]: (c) => {
        const cursor = (c.body as { cursor: string }).cursor;
        return cursor === "999999999"
          ? Response.json({ messages: [], next_cursor: "lots" })
          : Response.json({ messages: [{ id: "m0", role: "user", content: "Hi" }], next_cursor: "1" });
      },
    });
    const t = parts.parts.transport;
    const page = await t.request("chat.history", { agentId: "super-agent", sessionKey: "k" });
    expect(page).toEqual({ messages: [{ id: "m0", role: "user", content: "Hi", createdAt: undefined }] });
    // With earlier pages shown it is a failed read, worth retrying, never a reset that drops them.
    const kept = await t.request("chat.history", { agentId: "super-agent", sessionKey: "k", since: "40" }).catch((e: unknown) => e);
    expect(clientReasonOf(kept)).toBe("unexpected-answer");
    expect(classifyError(kept).retryable).toBe(true);
  });

  it("does not stop reading back on a page whose turns have no text", async () => {
    const reads: unknown[] = [];
    const { parts } = await boot({
      [HISTORY]: (c) => {
        const { cursor, limit } = c.body as { cursor: string; limit: number };
        reads.push(cursor);
        const start = Number(cursor);
        // Entries 200 to 399 are agent turns that only used tools: no text to show.
        const messages = Array.from({ length: limit }, (_, k) => {
          const i = start + k;
          return { id: `m${i}`, role: "assistant", content: i >= 200 ? "" : `#${i}` };
        });
        return Response.json({ cursor, next_cursor: String(start + limit), messages });
      },
    });
    const page = await parts.parts.transport.request("chat.history", { agentId: "super-agent", sessionKey: "k", before: "400" });
    expect(reads).toEqual(["200", "0"]);
    expect(ids(page)).toHaveLength(200);
    expect(ids(page).at(-1)).toBe("m199");
  });

  it("names a row without an id by its log position, the same on every read", async () => {
    const { parts } = await boot({
      [HISTORY]: (c) => {
        const { cursor, limit } = c.body as { cursor: string; limit: number };
        const start = Number(cursor);
        if (start > 300) return Response.json({ cursor, next_cursor: "300", reset: true, messages: [] });
        const end = Math.min(start + limit, 300);
        const messages = Array.from({ length: end - start }, (_, k) => ({ role: "user", content: `#${start + k}` }));
        return Response.json({ cursor, next_cursor: String(end), messages });
      },
    });
    const t = parts.parts.transport;
    const newest = await t.request("chat.history", { agentId: "super-agent", sessionKey: "k" });
    expect(ids(newest)[0]).toBe("p100");
    const older = await t.request("chat.history", { agentId: "super-agent", sessionKey: "k", before: "100" });
    expect(ids(older)[0]).toBe("p0");
    expect(ids(older).at(-1)).toBe("p99");
    const kept = await t.request("chat.history", { agentId: "super-agent", sessionKey: "k", since: "100" });
    expect(ids(kept)[0]).toBe("p100");
  });

  it("stops a kept-start read that does not move forward", async () => {
    let reads = 0;
    const { parts } = await boot({
      [HISTORY]: (c) => {
        reads += 1;
        const cursor = (c.body as { cursor: string }).cursor;
        return cursor === "999999999"
          ? Response.json({ messages: [], next_cursor: "900" })
          : Response.json({ messages: [{ id: `m${cursor}`, role: "user", content: "x" }], next_cursor: cursor });
      },
    });
    const page = await parts.parts.transport.request("chat.history", { agentId: "super-agent", sessionKey: "k", since: "10" });
    expect(reads).toBe(2);
    expect(ids(page)).toEqual(["m10"]);
  });

  it("refuses a position it never handed out, before any request", async () => {
    const log = followLog(500);
    const { parts } = await boot({ [HISTORY]: log.route });
    for (const bad of ["abc", "-1", "1e3", "1.5", "", "1234567890"]) {
      for (const key of ["before", "since"]) {
        const err = await parts.parts.transport
          .request("chat.history", { agentId: "super-agent", sessionKey: "k", [key]: bad })
          .catch((e: unknown) => e);
        expect(clientReasonOf(err)).toBe("incomplete-request");
      }
    }
    expect(log.reads).toEqual([]);
  });
});

describe("conversation list paging", () => {
  const SESSIONS = "/bff/api/workspaces/ws_1/sessions";
  const rows = (from: number, n: number) =>
    Array.from({ length: n }, (_, k) => ({ key: `agent:super-agent:app:direct:u_1-${from + k}`, agent_key: "super-agent" }));

  it("reads the first page as before and offers the next while the total says more remain", async () => {
    const { parts, bff } = await boot({
      [`GET ${SESSIONS}?limit=50`]: () => Response.json({ sessions: rows(0, 50), total: 120, limit: 50, offset: 0 }),
      [`GET ${SESSIONS}?limit=50&offset=50`]: () => Response.json({ sessions: rows(50, 50), total: 120, limit: 50, offset: 50 }),
      [`GET ${SESSIONS}?limit=50&offset=100`]: () => Response.json({ sessions: rows(100, 20), total: 120, limit: 50, offset: 100 }),
    });
    const t = parts.parts.transport;
    const first = (await t.request("sessions.list")) as { sessions: unknown[]; nextCursor?: string };
    expect(first.sessions).toHaveLength(50);
    expect(first.nextCursor).toBe("50");
    const second = (await t.request("sessions.list", { cursor: first.nextCursor })) as { nextCursor?: string };
    expect(second.nextCursor).toBe("100");
    const last = (await t.request("sessions.list", { cursor: second.nextCursor })) as { sessions: unknown[]; nextCursor?: string };
    expect(last.sessions).toHaveLength(20);
    expect(last.nextCursor).toBeUndefined();
    expect(bff.calls.filter((c) => c.path.startsWith(SESSIONS)).map((c) => c.path)).toEqual([
      `${SESSIONS}?limit=50`,
      `${SESSIONS}?limit=50&offset=50`,
      `${SESSIONS}?limit=50&offset=100`,
    ]);
  });

  it("offers no next page without a usable total, after an empty page, or at the total exactly", async () => {
    const answers = [
      { sessions: rows(0, 50) },
      { sessions: rows(0, 50), total: "many" },
      { sessions: rows(0, 50), total: -1 },
      { sessions: [], total: 120 },
      { sessions: rows(0, 50), total: 50 },
    ];
    for (const answer of answers) {
      const { parts } = await boot({ [`GET ${SESSIONS}?limit=50`]: () => Response.json(answer) });
      expect(await parts.parts.transport.request("sessions.list")).not.toHaveProperty("nextCursor");
    }
  });

  it("offers a next page only up to the relay's largest offset", async () => {
    const { parts } = await boot({
      [`GET ${SESSIONS}?limit=50&offset=999950`]: () => Response.json({ sessions: rows(0, 50), total: 2_000_000 }),
      [`GET ${SESSIONS}?limit=50&offset=1000000`]: () => Response.json({ sessions: rows(0, 50), total: 2_000_000 }),
    });
    const t = parts.parts.transport;
    expect(await t.request("sessions.list", { cursor: "999950" })).toHaveProperty("nextCursor", "1000000");
    expect(await t.request("sessions.list", { cursor: "1000000" })).not.toHaveProperty("nextCursor");
  });

  it("counts rows this client drops when telling whether more remain", async () => {
    // A row without a key is not shown, but the relay counted it.
    const { parts } = await boot({
      [`GET ${SESSIONS}?limit=50`]: () => Response.json({ sessions: [...rows(0, 49), { title: "no key" }], total: 51 }),
    });
    const page = (await parts.parts.transport.request("sessions.list")) as { sessions: unknown[]; nextCursor?: string };
    expect(page.sessions).toHaveLength(49);
    expect(page.nextCursor).toBe("50");
  });

  it("refuses a cursor it never handed out, before any request", async () => {
    const { parts, bff } = await boot({});
    for (const bad of ["x", "-50", "1000001", "5e1"]) {
      const err = await parts.parts.transport.request("sessions.list", { cursor: bad }).catch((e: unknown) => e);
      expect(clientReasonOf(err)).toBe("incomplete-request");
    }
    expect(bff.calls.filter((c) => c.path.startsWith(SESSIONS))).toEqual([]);
  });

  it("starts the list of another workspace from its first page", async () => {
    const { parts, bff } = await boot({
      "GET /bff/api/workspaces": threeWorkspaces,
      [`GET ${SESSIONS}?limit=50`]: () => Response.json({ sessions: rows(0, 50), total: 80 }),
      "GET /bff/api/workspaces/ws_2/sessions?limit=50": () => Response.json({ sessions: rows(0, 3), total: 3 }),
    });
    const t = parts.parts.transport;
    expect(await t.request("sessions.list")).toHaveProperty("nextCursor", "50");
    await parts.adapter.switchWorkspace("ws_2");
    const other = (await t.request("sessions.list")) as { sessions: unknown[]; nextCursor?: string };
    expect(other.sessions).toHaveLength(3);
    expect(other.nextCursor).toBeUndefined();
    expect(bff.calls.at(-1)?.path).toBe("/bff/api/workspaces/ws_2/sessions?limit=50");
  });
});

it("checks live responses before connecting and refuses extra grant authority", async () => {
  const { parts } = await boot({
    "POST /bff/api/workspaces/ws_1/live/status": () => Response.json({ enabled: true }),
    "POST /bff/api/workspaces/ws_1/live/start": () => Response.json({ url: "wss://example.invalid" }),
  });
  const t = parts.parts.transport;
  await expect(t.request("live.status", {})).resolves.toEqual({ enabled: true });
  const start = { agent_id: "assistant", session_key: "agent:assistant:app:direct:u-1", processor: "gemini-live", consent: true };
  await expect(t.request("live.start", { ...start, room: "wrong" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(t.request("live.start", start)).rejects.toThrow("Invalid live session response");
});
