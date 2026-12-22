import { describe, expect, it, vi } from "vitest";
import { createTokenClient, redirectUriFor } from "./oauth";
import { SessionStore } from "./session-store";
import { APP, FakeUpstream, ISSUER, MemoryStorage, SECRET } from "./test-harness";

const USER = { id: "u_1", email: "an@example.com", displayName: "An" };

function setup(accessTtlMs = 900_000) {
  const upstream = new FakeUpstream();
  const storage = new MemoryStorage();
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const tokens = () =>
    createTokenClient({ issuer: ISSUER, clientSecret: SECRET, redirectUri: redirectUriFor(APP), fetch: upstream.fetch, now });
  const store = new SessionStore(storage, tokens, now);
  const create = () =>
    store.create({
      tokens: {
        accessToken: "dfa_initial",
        accessExpiresAt: clock.now + accessTtlMs,
        refreshToken: "dfr_initial",
        refreshExpiresAt: clock.now + 30 * 86_400_000,
        scope: "workspaces chat",
      },
      user: USER,
      csrf: "c".repeat(43),
    });
  return { upstream, storage, clock, store, create };
}

describe("session store refresh", () => {
  it("answers the session a page starts with only once the console origin was read again", async () => {
    const t = setup(30_000);
    let answer: (origin: string) => void = () => {};
    const store = new SessionStore(
      t.storage,
      () =>
        createTokenClient({
          issuer: ISSUER,
          clientSecret: SECRET,
          redirectUri: redirectUriFor(APP),
          fetch: t.upstream.fetch,
          now: () => t.clock.now,
        }),
      () => t.clock.now,
      () => new Promise((resolve) => (answer = resolve)),
    );
    await t.create();
    const view = store.view();
    let answered = false;
    void view.then(() => (answered = true));
    await new Promise((resolve) => setTimeout(resolve));
    expect(answered).toBe(false);
    answer("https://console.example");
    expect(await view).toMatchObject({ user: USER, consoleOrigin: "https://console.example" });
  });

  it("hands out the new token without waiting for the console origin, and writes none once signed out", async () => {
    const t = setup(30_000);
    let answer: (origin: string) => void = () => {};
    const store = new SessionStore(
      t.storage,
      () =>
        createTokenClient({
          issuer: ISSUER,
          clientSecret: SECRET,
          redirectUri: redirectUriFor(APP),
          fetch: t.upstream.fetch,
          now: () => t.clock.now,
        }),
      () => t.clock.now,
      () => new Promise((resolve) => (answer = resolve)),
    );
    await t.create();
    expect(await store.accessToken()).toEqual({ ok: true, token: "dfa_access_1" });
    await store.signOut();
    answer("https://console.example");
    await new Promise((resolve) => setTimeout(resolve));
    expect(t.storage.data.size).toBe(0);
  });

  it("serves a fresh access token without calling the upstream", async () => {
    const t = setup();
    await t.create();
    expect(await t.store.accessToken()).toEqual({ ok: true, token: "dfa_initial" });
    expect(t.upstream.calls).toHaveLength(0);
  });

  it("reads the session's account and CSRF token without a refresh, even when one is due", async () => {
    const t = setup(30_000);
    expect(await t.store.identity()).toBeNull();
    await t.create();
    expect(await t.store.identity()).toEqual({ user: USER, csrf: "c".repeat(43), expiresAt: t.clock.now + 30 * 86_400_000 });
    expect(t.upstream.calls).toHaveLength(0);
    // Past the refresh lifetime the session is over, still without asking the upstream.
    t.clock.now += 31 * 86_400_000;
    expect(await t.store.identity()).toBeNull();
    expect(t.upstream.calls).toHaveLength(0);
  });

  it("refreshes concurrent callers with a single upstream call (no refresh-token reuse)", async () => {
    const t = setup(30_000); // inside the refresh skew: already due
    await t.create();
    const results = await Promise.all([t.store.accessToken(), t.store.accessToken(), t.store.refreshAfterReject("dfa_initial")]);
    expect(results.every((r) => r.ok && r.token === "dfa_access_1")).toBe(true);
    const refreshes = t.upstream.callsTo("/api/client/v1/auth/refresh");
    expect(refreshes).toHaveLength(1);
    expect(t.upstream.revoked).toBe(false);
  });

  it("spends each rotated refresh token exactly once", async () => {
    const t = setup(30_000);
    t.upstream.expiresIn = 30; // every new access token is due at once as well
    await t.create();
    await t.store.accessToken();
    await t.store.accessToken();
    const spent = t.upstream.callsTo("/api/client/v1/auth/refresh").map((c) => (c.body as { refresh_token: string }).refresh_token);
    expect(spent).toEqual(["dfr_initial", "dfr_refresh_1"]);
    expect(t.upstream.revoked).toBe(false);
  });

  it("refreshes after a rejected token only when that token is still the current one", async () => {
    const t = setup();
    await t.create();
    expect(await t.store.refreshAfterReject("dfa_initial")).toEqual({ ok: true, token: "dfa_access_1" });
    // A second request that failed with the old token reuses the new one instead of refreshing again.
    expect(await t.store.refreshAfterReject("dfa_initial")).toEqual({ ok: true, token: "dfa_access_1" });
    expect(t.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
  });

  it("ends the session when the upstream refuses the refresh", async () => {
    const t = setup(30_000);
    await t.create();
    t.upstream.revoked = true;
    expect(await t.store.accessToken()).toEqual({ ok: false, reason: "ended" });
    expect(t.storage.data.size).toBe(0);
    expect(await t.store.view()).toBeNull();
  });

  it("keeps the session when the upstream refuses the client rather than the grant, and says so in the log", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [status, code] of [
        [401, "invalid_client"],
        [400, "invalid_client"],
        [400, "unauthorized_client"],
      ] as const) {
        const t = setup(30_000);
        await t.create();
        const working = t.upstream.routes.get("POST /api/client/v1/auth/refresh")!;
        t.upstream.routes.set("POST /api/client/v1/auth/refresh", () => Response.json({ error: { code, message: "no" } }, { status }));
        expect(await t.store.accessToken()).toEqual({ ok: false, reason: "unavailable" });
        expect(t.storage.data.size).toBe(1);
        expect(await t.store.view()).not.toBeNull();
        expect(errors).toHaveBeenLastCalledWith(JSON.stringify({ event: "bff.client_auth_failed", step: "refresh", code }));
        // Once the secret is fixed, the same refresh token still works.
        t.upstream.routes.set("POST /api/client/v1/auth/refresh", working);
        expect(await t.store.accessToken()).toEqual({ ok: true, token: "dfa_access_1" });
      }
    } finally {
      errors.mockRestore();
    }
  });

  it("ends the session only for a refusal of the grant", async () => {
    for (const [status, code, outcome] of [
      [400, "invalid_grant", "ended"],
      [401, "invalid_grant", "ended"],
      [401, "token_revoked", "ended"],
      [401, "", "unavailable"],
      [401, "unauthenticated", "ended"],
      [401, "token_expired", "ended"],
      [400, "invalid_request", "unavailable"],
    ] as const) {
      const t = setup(30_000);
      await t.create();
      t.upstream.routes.set("POST /api/client/v1/auth/refresh", () =>
        code ? Response.json({ error: { code, message: "no" } }, { status }) : new Response(null, { status }),
      );
      expect(await t.store.accessToken(), `${status} ${code}`).toEqual({ ok: false, reason: outcome });
      expect(t.storage.data.size, `${status} ${code}`).toBe(outcome === "ended" ? 0 : 1);
    }
  });

  it("logs a refusal with an unknown code, by a known code only, and keeps the session", async () => {
    const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cases: Array<[() => Response, string]> = [
        [() => Response.json({ error: { code: "invalid_scope", message: "dfr_secret_in_message" } }, { status: 400 }), "invalid_scope"],
        [() => Response.json({ error: { code: "grant_paused" } }, { status: 401 }), "other"],
        [() => Response.json({ error: "weird code with spaces dfr_x" }, { status: 400 }), "other"],
        [() => Response.json({ error: { code: "dfr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } }, { status: 401 }), "other"],
        [() => Response.json({ error: { code: "dcs_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }, { status: 400 }), "other"],
        [() => new Response(null, { status: 401 }), "http_401"],
      ];
      for (const [answer, logged] of cases) {
        const t = setup(30_000);
        await t.create();
        warns.mockClear();
        t.upstream.routes.set("POST /api/client/v1/auth/refresh", answer);
        expect(await t.store.accessToken()).toEqual({ ok: false, reason: "unavailable" });
        expect(t.storage.data.size).toBe(1);
        expect(warns.mock.calls.map(([line]) => String(line))).toEqual([
          JSON.stringify({ event: "bff.refresh_unknown_code", code: logged }),
        ]);
      }
      // An answer that is not a refusal (5xx, 429, unreachable) is not an unknown code.
      const t = setup(30_000);
      await t.create();
      warns.mockClear();
      t.upstream.routes.set("POST /api/client/v1/auth/refresh", () => Response.json({ error: { code: "busy" } }, { status: 503 }));
      expect(await t.store.accessToken()).toEqual({ ok: false, reason: "unavailable" });
      expect(warns).not.toHaveBeenCalled();
    } finally {
      warns.mockRestore();
    }
  });

  it("keeps the session when the upstream cannot be reached", async () => {
    const t = setup(30_000);
    await t.create();
    t.upstream.routes.set("POST /api/client/v1/auth/refresh", () => new Response("bad gateway", { status: 502 }));
    expect(await t.store.accessToken()).toEqual({ ok: false, reason: "unavailable" });
    expect(t.storage.data.size).toBe(1);
  });

  it("ends a session whose refresh token expired, without calling the upstream", async () => {
    const t = setup();
    await t.create();
    t.clock.now += 31 * 86_400_000;
    expect(await t.store.accessToken()).toEqual({ ok: false, reason: "ended" });
    expect(t.upstream.calls).toHaveLength(0);
  });
});

describe("session store lifecycle", () => {
  it("completes a pending sign-in at most once, and never after it expired", async () => {
    const t = setup();
    const pending = { state: "s", codeVerifier: "v", returnTo: "/", expiresAt: t.clock.now + 600_000 };
    await t.store.startLogin(pending);
    expect(await t.store.takeLogin("s")).toEqual({ ok: true, pending });
    expect(await t.store.takeLogin("s")).toEqual({ ok: false, reason: "expired" });
    await t.store.startLogin(pending);
    t.clock.now += 601_000;
    expect(await t.store.takeLogin("s")).toEqual({ ok: false, reason: "expired" });
  });

  it("keeps a pending sign-in when a return carries another state", async () => {
    const t = setup();
    const pending = { state: "s", codeVerifier: "v", returnTo: "/", expiresAt: t.clock.now + 600_000 };
    await t.store.startLogin(pending);
    for (const other of ["", "x", "s2"]) expect(await t.store.takeLogin(other)).toEqual({ ok: false, reason: "mismatch" });
    expect(await t.store.takeLogin("s")).toEqual({ ok: true, pending });
  });

  it("deletes an abandoned pending sign-in when its alarm fires", async () => {
    const t = setup();
    await t.store.startLogin({ state: "s", codeVerifier: "v", returnTo: "/", expiresAt: t.clock.now + 600_000 });
    expect(await t.store.expire()).toBe(t.clock.now + 600_000);
    t.clock.now += 600_001;
    expect(await t.store.expire()).toBeNull();
    expect(t.storage.data.size).toBe(0);
  });

  it("signs out by revoking the current refresh token and deleting everything", async () => {
    const t = setup();
    await t.create();
    expect(await t.store.signOut()).toEqual({ revoked: true });
    expect((t.upstream.callsTo("/api/client/v1/auth/revoke")[0]!.body as { token: string }).token).toBe("dfr_initial");
    expect(t.storage.data.size).toBe(0);
    expect(await t.store.signOut()).toEqual({ revoked: false });
  });

  it("revokes the rotated token when sign-out arrives during a refresh", async () => {
    const t = setup(30_000);
    await t.create();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.upstream.routes.set("POST /api/client/v1/auth/refresh", async () => {
      await gate;
      return t.upstream.issue();
    });
    const refreshing = t.store.accessToken();
    await vi.waitFor(() => expect(t.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1));
    const out = t.store.signOut();
    release();
    expect(await refreshing).toEqual({ ok: true, token: "dfa_access_1" });
    expect(await out).toEqual({ revoked: true });
    expect((t.upstream.callsTo("/api/client/v1/auth/revoke")[0]!.body as { token: string }).token).toBe("dfr_refresh_1");
    expect(t.storage.data.size).toBe(0);
  });

  it("never brings a signed-out session back when a refresh finishes after the sign-out", async () => {
    const t = setup(30_000);
    await t.create();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.upstream.routes.set("POST /api/client/v1/auth/refresh", async () => {
      await gate;
      return t.upstream.issue();
    });
    const refreshing = t.store.accessToken();
    await vi.waitFor(() => expect(t.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1));
    // The storage is cleared under the refresh, as a sign-out in another request would.
    await t.storage.deleteAll();
    release();
    expect(await refreshing).toEqual({ ok: false, reason: "ended" });
    expect(t.storage.data.size).toBe(0);
    expect((t.upstream.callsTo("/api/client/v1/auth/revoke")[0]!.body as { token: string }).token).toBe("dfr_refresh_1");
  });

  it("schedules deletion at the end of the session's lifetime", async () => {
    const t = setup();
    expect(await t.store.expire()).toBeNull();
    await t.create();
    const due = await t.store.expire();
    expect(due).toBe(t.clock.now + 30 * 86_400_000);
    t.clock.now = due! + 1;
    expect(await t.store.expire()).toBeNull();
    expect(t.storage.data.size).toBe(0);
  });
});
