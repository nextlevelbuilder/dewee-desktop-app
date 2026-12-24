import type { RpcError } from "@dewee/core";
import { ACCOUNT_HEADER, accountHeaderValue } from "@dewee/web-worker/account-header";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendFailure } from "../../../../packages/app-core/src/features/conversation/errors";
import { BffClient } from "./bff-client";
import { probeBff } from "./bff-runtime";
import { watchOtherTabs } from "./other-tabs";

type Person = { id: string; email: string; displayName: string };
const AN: Person = { id: "u_1", email: "an@example.com", displayName: "An" };
const BINH: Person = { id: "u_2", email: "binh@example.com", displayName: "Bình" };
const token = (n: number) => String(n).repeat(43);

const STREAM = "/bff/api/workspaces/ws_1/chat/stream";
const LOGOUT = "/bff/auth/logout";
const SEND = { agentId: "super-agent", sessionKey: "k", message: "Hello" };
const KEY = "11111111-1111-4111-8111-111111111111";
const DEVICE = "22222222-2222-4222-8222-222222222222";
const REVOKE = `/bff/api/workspaces/ws_1/devices/${DEVICE}/revoke`;

interface Sent {
  path: string;
  body: string | undefined;
  csrf: string | null;
  account: string | null;
  key: string | null;
}

const error = (status: number, code: string) => Response.json({ error: { code, message: "Refused." } }, { status });

/**
 * One browser's session as the Worker keeps it, checked in the Worker's order: the session, then
 * the account, then the CSRF token. `taken` is what passed those checks. Only a relayed answer
 * names the account; a refusal of the Worker's own does not.
 */
function browserSession() {
  let current: { who: Person; csrf: string } | null = { who: AN, csrf: token(1) };
  let read: (() => Response | Promise<Response>) | null = null;
  let relayed: ((path: string) => Response) | null = null;
  let beforeAnswer: ((path: string) => Promise<void> | void) | null = null;
  const sent: Sent[] = [];
  const taken: Sent[] = [];
  const reads: (AbortSignal | null | undefined)[] = [];
  const sessionAnswer = () =>
    Response.json({
      signIn: "available",
      issuer: "https://issuer.example",
      session: current && { user: current.who, expiresAt: "2026-12-31T00:00:00.000Z" },
      csrfToken: current?.csrf ?? null,
    });
  const answer = (call: Sent, unsafe: boolean): Response => {
    if (!current) return error(401, "session_ended");
    if (call.account !== accountHeaderValue(current.who.id)) return error(409, "account_changed");
    if (unsafe && call.csrf !== current.csrf) return error(403, "csrf_failed");
    if (unsafe) taken.push(call);
    if (call.path === LOGOUT) {
      current = null;
      return Response.json({ signedOut: true, revoked: true });
    }
    const res =
      (unsafe && relayed?.(call.path)) ||
      (call.path === STREAM
        ? new Response('event: chat.started\ndata: {"run_id":"r1"}\n\n', { headers: { "content-type": "text/event-stream" } })
        : call.path.startsWith("/bff/api/workspaces?") || call.path === "/bff/api/workspaces"
          ? Response.json({ workspaces: [{ id: "ws_1", name: "Acme", status: "active" }] })
          : Response.json({ ok: true }));
    res.headers.set(ACCOUNT_HEADER, accountHeaderValue(current.who.id));
    return res;
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path === "/bff/session") {
      reads.push(init?.signal);
      return read ? read() : sessionAnswer();
    }
    const headers = new Headers(init?.headers);
    const call: Sent = {
      path,
      body: init?.body === undefined || init.body === null ? undefined : String(init.body),
      csrf: headers.get("x-dewee-csrf"),
      account: headers.get(ACCOUNT_HEADER),
      key: headers.get("idempotency-key"),
    };
    const unsafe = (init?.method ?? "GET") !== "GET";
    if (unsafe) sent.push(call);
    const res = answer(call, unsafe);
    if (unsafe) await beforeAnswer?.(path);
    return res;
  };
  return {
    fetch,
    sent,
    taken,
    reads,
    sessionAnswer,
    signIn: (who: Person | null, n = 2) => {
      current = who && { who, csrf: token(n) };
    },
    onRead: (handler: typeof read) => {
      read = handler;
    },
    onRelay: (handler: typeof relayed) => {
      relayed = handler;
    },
    /** Runs after a state-changing request was answered, before the page gets the answer. */
    onAnswer: (handler: typeof beforeAnswer) => {
      beforeAnswer = handler;
    },
    /** Holds the next session reads, answered as the session is when each arrives, until released. */
    holdReads: () => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      read = async () => {
        const res = sessionAnswer();
        await gate;
        return res;
      };
      return release;
    },
  };
}

async function page() {
  const browser = browserSession();
  const notify = vi.fn();
  const nav = { assign: vi.fn<(url: string) => void>(), returnPath: () => "/chat", reload: vi.fn<() => void>() };
  const probe = await probeBff({ fetch: browser.fetch, nav, timeoutMs: 2_500, notify });
  if (probe.status !== "ready") throw new Error(`BFF probe: ${probe.status}`);
  const { adapter, parts } = probe.bff;
  browser.reads.length = 0;
  const request = (method: "chat.send" | "devices.revoke" | "devboxes.stop" | "chat.history", params: unknown, signal?: AbortSignal) =>
    parts.transport.request(method, params, { signal }).then(
      (value) => ({ value }),
      (reason: unknown) => ({ reason }),
    );
  return { browser, adapter, notify, request, send: () => request("chat.send", SEND) };
}

const signal = () => new AbortController().signal;
/** Refused before it had any effect, by nobody's fault: reads as "Not sent", and may be tried again. */
const NOT_SENT = { reason: { code: "WORKSPACE_UNCONFIRMED", retryable: true } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a request refused because another tab signed in again", () => {
  it("reads the session once and repeats the same request once for the same person", async () => {
    const { browser, send, adapter } = await page();
    browser.signIn(AN);

    expect(await send()).toEqual({ value: { runId: "r1", sessionKey: "k" } });
    expect(browser.reads).toHaveLength(1);
    expect(browser.sent.map((s) => s.csrf)).toEqual([token(1), token(2)]);
    expect(browser.sent[1]).toEqual({ ...browser.sent[0], csrf: token(2) });
    expect(browser.taken).toHaveLength(1);
    expect(adapter.getSession()).toMatchObject({ status: "signed-in", account: { id: AN.id } });

    // The new token is kept: the next one goes out right the first time.
    await send();
    expect(browser.reads).toHaveLength(1);
    expect(browser.sent).toHaveLength(3);
  });

  it("repeats a side effect under the same idempotency key", async () => {
    const { browser, request } = await page();
    browser.signIn(AN);
    expect(await request("devices.revoke", { deviceId: DEVICE, idempotencyKey: KEY })).toEqual({ value: { ok: true } });
    expect(browser.sent.map((s) => [s.path, s.key])).toEqual([
      [REVOKE, KEY],
      [REVOKE, KEY],
    ]);
  });

  it("never repeats more than once", async () => {
    const { browser, send } = await page();
    let n = 2;
    // Another sign-in lands before every request.
    browser.signIn(AN, n);
    browser.onRead(() => {
      const res = browser.sessionAnswer();
      n += 1;
      browser.signIn(AN, n);
      return res;
    });
    expect(await send()).toMatchObject({ reason: { code: "PERMISSION_DENIED", details: { relayCode: "csrf_failed" } } });
    expect(browser.sent).toHaveLength(2);
    expect(browser.reads).toHaveLength(1);
    expect(browser.taken).toEqual([]);
  });

  it("shares one session read between requests refused together, and repeats each once", async () => {
    const { browser, send, request } = await page();
    browser.signIn(AN);
    const release = browser.holdReads();
    const all = [send(), request("devices.revoke", { deviceId: DEVICE, idempotencyKey: KEY }), send()];
    await vi.waitFor(() => expect(browser.sent).toHaveLength(3));
    await settle();
    release();
    for (const outcome of await Promise.all(all)) expect(outcome).toHaveProperty("value");
    expect(browser.reads).toHaveLength(1);
    expect(browser.sent).toHaveLength(6);
    expect(browser.taken).toHaveLength(3);
  });

  it("uses a token read while the refusal was on its way, without reading the session again", async () => {
    const { browser, send, adapter } = await page();
    browser.signIn(AN);
    browser.onAnswer(async () => {
      browser.onAnswer(null);
      await adapter.recheckSession();
    });
    expect(await send()).toHaveProperty("value");
    expect(browser.reads).toHaveLength(1);
    expect(browser.taken).toHaveLength(1);
  });

  it("repeats a refused sign-out too, so it still ends the session", async () => {
    const { browser, adapter } = await page();
    browser.signIn(AN);
    await adapter.signOut(AN.id, signal());
    expect(adapter.getSession().status).toBe("signed-out");
    expect(browser.taken.map((s) => s.path)).toEqual([LOGOUT]);
  });

  it("repeats a refused sign-out though a sign-out was announced meanwhile, as this page's own is", async () => {
    const { browser, adapter } = await page();
    browser.signIn(AN);
    const release = browser.holdReads();
    const signingOut = adapter.signOut(AN.id, signal());
    await vi.waitFor(() => expect(browser.reads).toHaveLength(1));
    adapter.signOutAnnounced();
    release();
    await signingOut;
    expect(browser.taken.map((s) => s.path)).toEqual([LOGOUT]);
  });
});

describe("a refused request that is not repeated", () => {
  it("leaves a DevBox action to the person's next press, which goes out with the new token", async () => {
    const { browser, request } = await page();
    browser.signIn(AN);
    const params = { devboxId: DEVICE, revision: "r1" };
    expect(await request("devboxes.stop", params)).toMatchObject(NOT_SENT);
    expect(browser.sent).toHaveLength(1);
    expect(browser.taken).toEqual([]);
    expect(browser.reads).toHaveLength(1);
    expect(await request("devboxes.stop", params)).toEqual({ value: { ok: true } });
    expect(browser.sent.map((s) => s.csrf)).toEqual([token(1), token(2)]);
    expect(browser.reads).toHaveLength(1);
  });

  it("follows no redirect with a request that goes out once, and reads one as no answer", async () => {
    const fetched = vi.fn<typeof fetch>(() => Promise.reject(new TypeError("redirect")));
    const client = new BffClient({ fetch: fetched });
    await expect(client.json("POST", REVOKE, {}, undefined, { once: true })).rejects.toMatchObject({ name: "NoAnswerError" });
    expect(fetched).toHaveBeenCalledOnce();
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
  });

  it("sends nothing for another account that signed in meanwhile", async () => {
    const { browser, send, adapter } = await page();
    browser.signIn(AN);
    browser.onAnswer(() => browser.signIn(BINH, 3));
    expect(await send()).toMatchObject({ reason: { code: "ACCOUNT_CHANGED" } });
    expect(browser.sent).toHaveLength(1);
    expect(adapter.stopped()).toMatchObject({ reason: "account-changed", from: { id: AN.id }, to: "Bình" });
  });

  it("ends the session here when nobody is signed in any more", async () => {
    const { browser, send, adapter, notify } = await page();
    browser.signIn(AN);
    browser.onAnswer(() => browser.signIn(null));
    expect(await send()).toMatchObject({ reason: { code: "UNAUTHENTICATED", clientReason: "sign-in" } });
    expect(browser.sent).toHaveLength(1);
    expect(adapter.getSession().status).toBe("signed-out");
    expect(notify).toHaveBeenCalledExactlyOnceWith("session_ended");
  });

  it("does not send a sign-out again when nobody is signed in any more", async () => {
    const { browser, adapter } = await page();
    browser.signIn(AN);
    browser.onAnswer(() => browser.signIn(null));
    await adapter.signOut(AN.id, signal()).catch(() => undefined);
    expect(browser.sent.map((s) => s.path)).toEqual([LOGOUT]);
    expect(adapter.getSession().status).toBe("signed-out");
  });

  it("stays unsent when the session ended meanwhile, even if a later read finds the same person", async () => {
    const browser = browserSession();
    const client = new BffClient({ fetch: browser.fetch });
    await client.session();
    browser.signIn(AN);
    const release = browser.holdReads();
    const revoking = client.json("POST", REVOKE, {}).catch((reason: unknown) => reason);
    await vi.waitFor(() => expect(browser.reads).toHaveLength(2));
    client.forget();
    browser.onRead(null);
    await client.session();
    release();
    // They are signed in again, so nothing asks them to sign in.
    expect(await revoking).toMatchObject(NOT_SENT.reason);
    expect(browser.sent).toHaveLength(1);
  });

  it("stays unsent when the person signs out here while the session is read, even if that sign-out fails", async () => {
    const { browser, send, adapter } = await page();
    browser.signIn(AN);
    const release = browser.holdReads();
    const sending = send();
    await vi.waitFor(() => expect(browser.reads).toHaveLength(1));
    browser.onRelay(null);
    browser.onAnswer((path) => {
      if (path === LOGOUT) throw new TypeError("offline");
    });
    const signingOut = adapter.signOut(AN.id, signal()).catch(() => "failed");
    release();
    expect(await sending).toMatchObject(NOT_SENT);
    expect(await signingOut).toBe("failed");
    expect(browser.sent.filter((s) => s.path === STREAM)).toHaveLength(1);
  });

  it("stays unsent when another tab says it signed out, though the same person is signed in again", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const { browser, send, adapter } = await page();
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as const });
    const stop = watchOtherTabs(adapter, { win, doc });
    const signOutHeard = () => win.dispatchEvent(Object.assign(new Event("storage"), { key: "dewee:sign-out", newValue: "t" }));
    browser.signIn(AN);
    const release = browser.holdReads();
    const sending = send();
    await vi.waitFor(() => expect(browser.reads).toHaveLength(1));
    signOutHeard();
    release();
    // This page is still signed in, so nothing asks the person to sign in.
    expect(await sending).toMatchObject(NOT_SENT);
    expect(adapter.getSession().status).toBe("signed-in");
    expect(browser.taken).toEqual([]);

    // What the person sends after that sign-out is theirs to send, and is repeated as usual.
    browser.signIn(AN, 3);
    expect(await send()).toHaveProperty("value");
    expect(browser.taken).toHaveLength(1);
    stop();
  });

  it("leaves a server's own refusal of that name alone: only the Worker's comes before any effect", async () => {
    const { browser, send } = await page();
    browser.onRelay(() => error(403, "csrf_failed"));
    expect(await send()).toMatchObject({ reason: { code: "PERMISSION_DENIED" } });
    expect(browser.sent).toHaveLength(1);
    expect(browser.reads).toEqual([]);
  });

  it.each<[string, () => Response | Promise<Response>, number | undefined]>([
    ["the connection is lost", () => Promise.reject(new TypeError("offline")), undefined],
    ["the server fails", () => error(503, "unavailable"), undefined],
    ["reads are limited", () => Response.json({ error: { code: "rate_limited", retry_after_seconds: 30 } }, { status: 429 }), 30_000],
  ])("says it was not sent when the session cannot be read because %s", async (_name, read, retryAfterMs) => {
    const { browser, send } = await page();
    browser.signIn(AN);
    browser.onRead(read);
    const outcome = await send();
    expect(outcome).toMatchObject(NOT_SENT);
    // The message shows "Not sent" with Retry, not "Not confirmed yet".
    const reason = "reason" in outcome ? outcome.reason : undefined;
    expect(sendFailure(reason, "connected")).toEqual({ delivery: "failed", retryable: true });
    expect((reason as RpcError).retryAfterMs).toBe(retryAfterMs);
    expect(browser.sent).toHaveLength(1);
    expect(browser.taken).toEqual([]);

    // Trying again once the session can be read sends it.
    browser.onRead(null);
    expect(await send()).toHaveProperty("value");
    expect(browser.taken).toHaveLength(1);
  });

  it("does not say it was not sent when the repeat itself gets no answer: that one may have run", async () => {
    const { browser, send } = await page();
    browser.signIn(AN);
    browser.onAnswer(() => {
      if (browser.taken.length > 0) throw new TypeError("offline");
    });
    const outcome = await send();
    expect(outcome).toMatchObject({ reason: { name: "NoAnswerError", code: "UNAVAILABLE" } });
    expect(sendFailure("reason" in outcome ? outcome.reason : undefined, "connected").delivery).toBe("unknown");
    expect(browser.taken).toHaveLength(1);
  });

  it("gives up on a session read that never answers", async () => {
    const { browser, send } = await page();
    browser.signIn(AN);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    browser.onRead(
      () => new Promise((_resolve, reject) => deadline.signal.addEventListener("abort", () => reject(deadline.signal.reason))),
    );
    const sending = send();
    await vi.waitFor(() => expect(browser.reads).toEqual([deadline.signal]));
    deadline.abort(new DOMException("Too slow.", "TimeoutError"));
    expect(await sending).toMatchObject(NOT_SENT);
    expect(browser.sent).toHaveLength(1);
  });

  it("stops waiting at once when its caller cancels", async () => {
    const { browser, request } = await page();
    browser.signIn(AN);
    const release = browser.holdReads();
    const caller = new AbortController();
    const reading = request("chat.history", { sessionKey: "k" }, caller.signal);
    await vi.waitFor(() => expect(browser.reads).toHaveLength(1));
    caller.abort();
    expect(await reading).toMatchObject({ reason: { name: "AbortError" } });
    release();
    await settle();
    expect(browser.sent).toHaveLength(1);
  });

  it("does not wait for the session when its caller had cancelled before the refusal arrived", async () => {
    const browser = browserSession();
    const client = new BffClient({ fetch: browser.fetch });
    await client.session();
    browser.signIn(AN);
    const release = browser.holdReads();
    const caller = new AbortController();
    browser.onAnswer(() => caller.abort());
    await expect(client.json("POST", REVOKE, {}, caller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(browser.sent).toHaveLength(1);
    release();
  });

  it("leaves no listener on its caller's signal once the session was read", async () => {
    const browser = browserSession();
    const client = new BffClient({ fetch: browser.fetch });
    await client.session();
    const { signal: caller } = new AbortController();
    const added = vi.spyOn(caller, "addEventListener");
    const removed = vi.spyOn(caller, "removeEventListener");
    browser.signIn(AN);
    await client.json("POST", REVOKE, {}, caller);
    expect(added).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(removed).toHaveBeenCalledExactlyOnceWith("abort", added.mock.calls[0]?.[1]));
  });

  it("never takes a session back that was read before the sign-out here finished", async () => {
    const { browser, adapter, send } = await page();
    const release = browser.holdReads();
    const reading = adapter.recheckSession();
    await vi.waitFor(() => expect(browser.reads).toHaveLength(1));
    await adapter.signOut(AN.id, signal());
    release();
    await reading;
    // Nothing of the account is bound again: signing out once more names nobody.
    await adapter.signOut(AN.id, signal()).catch(() => undefined);
    expect(browser.sent.at(-1)).toMatchObject({ path: LOGOUT, csrf: null, account: null });
    expect(await send()).toMatchObject({ reason: { code: "UNAUTHENTICATED" } });
  });
});

describe("a session read begun before the account was forgotten and bound again", () => {
  /** A client bound to An, whose reads are held; `rebind` forgets the account and binds it again with a new token. */
  async function bound() {
    const browser = browserSession();
    const onSessionEnded = vi.fn();
    const onAccountChanged = vi.fn();
    const client = new BffClient({ fetch: browser.fetch, onSessionEnded, onAccountChanged });
    await client.session();
    const rebind = async () => {
      client.forget();
      browser.signIn(AN, 3);
      browser.onRead(null);
      await client.session();
    };
    return { browser, client, onSessionEnded, onAccountChanged, rebind };
  }

  it("does not end the newer session when it found nobody signed in", async () => {
    const { browser, client, onSessionEnded, rebind } = await bound();
    browser.signIn(null);
    const release = browser.holdReads();
    const checking = client.recheck();
    await rebind();
    release();
    await checking;
    expect(onSessionEnded).not.toHaveBeenCalled();
    expect(client.hasSession).toBe(true);
  });

  it("does not replace the newer session's token", async () => {
    const { browser, client, rebind } = await bound();
    const release = browser.holdReads();
    const reading = client.session();
    await rebind();
    release();
    await reading;
    await client.json("POST", REVOKE, {});
    expect(browser.sent.map((s) => s.csrf)).toEqual([token(3)]);
  });

  it.each<[string, Person | null]>([
    ["nobody", null],
    ["another account", BINH],
  ])("does not end or stop the newer session when a refusal's read found %s", async (_name, who) => {
    const { browser, client, onSessionEnded, onAccountChanged, rebind } = await bound();
    browser.signIn(BINH);
    const release = browser.holdReads();
    browser.onAnswer(() => browser.signIn(who));
    await expect(client.json("POST", REVOKE, {})).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    browser.onAnswer(null);
    await rebind();
    release();
    await settle();
    expect(onSessionEnded).not.toHaveBeenCalled();
    expect(onAccountChanged).not.toHaveBeenCalled();
    expect(client.hasSession).toBe(true);
    await client.json("POST", REVOKE, {});
    expect(browser.taken).toHaveLength(1);
  });

  it("does not stop the newer session when a refusal's read fails", async () => {
    const { browser, client, onAccountChanged, rebind } = await bound();
    let fail = () => {};
    browser.signIn(BINH);
    browser.onRead(() => new Promise((_resolve, reject) => (fail = () => reject(new TypeError("offline")))));
    await expect(client.json("POST", REVOKE, {})).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await rebind();
    fail();
    await settle();
    expect(onAccountChanged).not.toHaveBeenCalled();
  });
});
