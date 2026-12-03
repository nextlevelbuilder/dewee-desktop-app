import { SignInFailure } from "@dewee/app-core";
import { classifyError, clientReasonOf, isNoAnswer, KEPT_FEATURE_IDS, NoAnswerError, RpcError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { type ClientRelay, createDesktopSession, type HostBridge, loadAppViewOrigin, SESSION_EVENT } from "./desktop-session";

const LAN = {
  id: "dewee.acme.example|user_lan",
  user: { id: "user_lan", name: "Lan" },
  workspace: null,
  server: "self-hosted",
  where: "dewee.acme.example",
};
const signedIn = (generation: number, account = LAN) => ({ generation, session: { status: "signed-in", account } });
const signedOut = (generation: number) => ({ generation, session: { status: "signed-out" } });

type Handler = (args: Record<string, unknown> | undefined) => unknown;

/** A fake native host: commands answer from `handlers`, events go to the listener. */
function fakeHost(handlers: Record<string, Handler>) {
  let emit: (payload: unknown) => void = () => {};
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const bridge: HostBridge = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      const handler = handlers[command];
      if (!handler) throw new Error(`unexpected command ${command}`);
      return (await handler(args)) as T;
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(SESSION_EVENT);
      emit = (payload) => handler(payload as T);
      return () => {
        emit = () => {};
      };
    },
    channel: <T>(onMessage: (value: T) => void) => ({ send: onMessage }),
  };
  return { bridge, calls, emit: (payload: unknown) => emit(payload) };
}

const reject = (value: unknown) => () => Promise.reject(value);

const SERVER = {
  origin: "https://dewee.acme.example",
  host: "dewee.acme.example",
  kind: "self-hosted" as const,
  version: "",
  requiredVersion: "",
  compatible: true,
  signInMethod: "",
  privateCa: false,
};

/** The fake channel a command received as `key`. */
function channelArg<T>(args: Record<string, unknown> | undefined, key: string): { send: (value: T) => void } {
  const channel = args?.[key];
  if (!channel) throw new Error(`no channel ${key}`);
  return channel as { send: (value: T) => void };
}

describe("desktop session", () => {
  it("loads the stored session before the first render", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1) });
    const { adapter, transport } = await createDesktopSession(host.bridge);
    expect(adapter.getSession()).toEqual({ status: "signed-in", account: LAN });
    expect(adapter.getSession()).toBe(adapter.getSession());
    expect(transport.state()).toBe("connected");
  });

  it("reports a host-started sign-out with the transport already signed out", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1) });
    const { adapter, transport } = await createDesktopSession(host.bridge);
    const seen: string[] = [];
    transport.onState((state) => seen.push(`transport:${state}`));
    adapter.subscribe(() => seen.push(`listener:${transport.state()}:${adapter.getSession().status}`));

    host.emit(signedOut(2));
    expect(seen).toEqual(["transport:signed-out", "listener:signed-out:signed-out"]);
    await expect(transport.request("agents.list")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("ignores a notification older than what it already knows", async () => {
    const host = fakeHost({ auth_session: () => signedOut(3) });
    const { adapter } = await createDesktopSession(host.bridge);
    const listener = vi.fn();
    adapter.subscribe(listener);
    host.emit(signedIn(2));
    host.emit(signedOut(4));
    expect(adapter.getSession().status).toBe("signed-out");
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps notifying the other listeners when one throws", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1) });
    const { adapter } = await createDesktopSession(host.bridge);
    const later = vi.fn();
    adapter.subscribe(() => {
      throw new Error("listener failed");
    });
    adapter.subscribe(later);
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    host.emit(signedOut(2));
    expect(later).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith("A session listener failed", expect.objectContaining({ message: "listener failed" }));
    report.mockRestore();
  });

  it("signs in and resolves only once getSession reports the account", async () => {
    let generation = 0;
    const host = fakeHost({
      auth_session: () => (generation === 0 ? signedOut(0) : signedIn(generation)),
      auth_begin: (args) => {
        channelArg<number>(args, "onWaiting").send(1234);
        const hint = channelArg<unknown>(args, "onHint");
        for (const value of ["other-account", "something-new", 7, "cleared"]) hint.send(value);
        generation = 1;
        return LAN;
      },
    });
    const { adapter } = await createDesktopSession(host.bridge);
    const onWaiting = vi.fn();
    const onHint = vi.fn();
    const server = {
      origin: "https://dewee.acme.example",
      host: "dewee.acme.example",
      kind: "self-hosted" as const,
      version: "",
      requiredVersion: "",
      compatible: true,
      signInMethod: "",
      privateCa: false,
    };
    const account = await adapter.begin(server, { signal: new AbortController().signal, onWaiting, onHint });
    expect(account).toEqual(LAN);
    expect(onWaiting).toHaveBeenCalledWith(1234);
    // Only hints the app knows reach it; "cleared" withdraws the hint.
    expect(onHint.mock.calls).toEqual([["other-account"], [null]]);
    expect(adapter.getSession()).toEqual({ status: "signed-in", account: LAN });
    expect(host.calls.find((c) => c.command === "auth_begin")?.args).toMatchObject({ origin: server.origin, kind: "self-hosted" });
  });

  it("asks for the browser's result page in the app's language", async () => {
    const host = fakeHost({ auth_session: () => signedOut(0), auth_begin: () => LAN });
    let locale: "en" | "vi" = "en";
    const { adapter } = await createDesktopSession(host.bridge, () => locale);
    locale = "vi";
    await adapter.begin(SERVER, { signal: new AbortController().signal, onWaiting: () => {} });
    expect(host.calls.find((c) => c.command === "auth_begin")?.args).toMatchObject({ locale: "vi" });
  });

  it("never signs out an account when a sign-in finishes just as it is cancelled", async () => {
    let finish: (value: unknown) => void = () => {};
    const host = fakeHost({
      auth_session: () => signedIn(1),
      auth_begin: () => new Promise((resolve) => (finish = resolve)),
      auth_cancel: () => undefined,
    });
    const { adapter } = await createDesktopSession(host.bridge);
    const ctrl = new AbortController();
    const pending = adapter.begin(SERVER, { signal: ctrl.signal, onWaiting: () => {} });
    ctrl.abort();
    finish(LAN);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(host.calls.map((c) => c.command)).not.toContain("auth_sign_out");
  });

  it("names the secure-store entries the host keeps, and only a plausible name", async () => {
    const host = fakeHost({ auth_session: () => ({ ...signedIn(1), secureStore: "keychain", secureStoreEntry: "sh.dewee.desktop.beta" }) });
    const { adapter } = await createDesktopSession(host.bridge);
    expect(adapter.secureStoreEntry).toBe("sh.dewee.desktop.beta");
    for (const odd of ["Sh.Dewee", "a b", "", 7, "x".repeat(101)]) {
      host.emit({ generation: 2, session: { status: "signed-out" }, secureStore: "keychain", secureStoreEntry: odd });
      expect(adapter.secureStoreEntry).toBe("sh.dewee.desktop.beta");
    }
    const older = fakeHost({ auth_session: () => ({ ...signedIn(1), secureStore: "keychain" }) });
    expect((await createDesktopSession(older.bridge)).adapter.secureStoreEntry).toBeUndefined();
  });

  it("shows how a session ended and names the platform's secure store", async () => {
    const host = fakeHost({ auth_session: () => ({ ...signedIn(1), secureStore: "keychain" }) });
    const { adapter } = await createDesktopSession(host.bridge);
    expect(adapter.secureStore).toBe("keychain");
    const listener = vi.fn();
    adapter.subscribe(listener);
    host.emit({ generation: 2, session: { status: "signed-out", notice: "local-copy-pending" }, secureStore: "keychain" });
    expect(adapter.getSession()).toEqual({ status: "signed-out", notice: "local-copy-pending" });
    // The deletion went through: same signed-out session, without the notice.
    host.emit({ generation: 3, session: { status: "signed-out" }, secureStore: "keychain" });
    expect(adapter.getSession()).toEqual({ status: "signed-out" });
    expect(listener).toHaveBeenCalledTimes(2);
    // A notice this app does not know is not shown.
    host.emit({ generation: 4, session: { status: "signed-out", notice: "something-new" }, secureStore: "elsewhere" });
    expect(adapter.getSession()).toEqual({ status: "signed-out" });
    expect(adapter.secureStore).toBe("keychain");
    host.emit({ generation: 5, session: { status: "signed-out", notice: "local-copy-kept" }, secureStore: "keychain" });
    expect(adapter.getSession()).toEqual({ status: "signed-out", notice: "local-copy-kept" });
    host.emit({ generation: 6, session: { status: "signed-out", notice: "record-unreadable" }, secureStore: "keychain" });
    expect(adapter.getSession()).toEqual({ status: "signed-out", notice: "record-unreadable" });
    host.emit({ generation: 7, session: { status: "signed-out", notice: "record-unavailable" }, secureStore: "keychain" });
    expect(adapter.getSession()).toEqual({ status: "signed-out", notice: "record-unavailable" });
  });

  it.each([
    ["en", "You switched accounts while this was running, so Dewee stopped it."],
    ["vi", "Bạn đã chuyển tài khoản trong lúc việc này đang chạy, nên Dewee đã dừng lại."],
  ] as const)("explains a request stopped by an account switch (%s)", async (locale, message) => {
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_workspaces: reject({
        code: "ACCOUNT_CHANGED",
        message: "host text",
        details: { relay_code: "account_changed" },
      }),
    });
    const { relay } = await createDesktopSession(host.bridge, () => locale);
    const error = await relay.workspaces().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).message).toContain(message);
    expect(classifyError(error)).toMatchObject({ kind: "unknown", code: "ACCOUNT_CHANGED", retryable: false });
  });

  it("cancels the browser step on abort and leaves nothing behind", async () => {
    let finish: (value: unknown) => void = () => {};
    const host = fakeHost({
      auth_session: () => signedOut(0),
      auth_begin: () => new Promise((resolve) => (finish = resolve)),
      auth_cancel: () => finish(Promise.reject({ reason: "cancelled" })),
    });
    const { adapter } = await createDesktopSession(host.bridge);
    const ctrl = new AbortController();
    const server = {
      origin: "https://x.example",
      host: "x.example",
      kind: "self-hosted" as const,
      version: "",
      requiredVersion: "",
      compatible: true,
      signInMethod: "",
      privateCa: false,
    };
    const pending = adapter.begin(server, { signal: ctrl.signal, onWaiting: () => {} });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(host.calls.map((c) => c.command)).toContain("auth_cancel");
  });

  it.each([
    ["not-offered", "not-offered"],
    ["secure-store", "secure-store"],
    ["account-limit", "account-limit"],
    ["local-check", "local-check"],
    ["unreachable", "unreachable"],
    ["something-new", "failed"],
  ])("explains a host failure %s as %s", async (reason, expected) => {
    const host = fakeHost({ auth_session: () => signedOut(0), auth_discover: reject({ reason }) });
    const { adapter } = await createDesktopSession(host.bridge);
    const failure = await adapter.discover("https://x.example", "self-hosted", new AbortController().signal).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SignInFailure);
    expect((failure as SignInFailure).reason).toBe(expected);
  });

  it("signs out through the host and follows the ended session", async () => {
    let generation = 1;
    const host = fakeHost({
      auth_session: () => (generation === 1 ? signedIn(1) : signedOut(generation)),
      auth_sign_out: () => {
        generation = 2;
      },
    });
    const { adapter } = await createDesktopSession(host.bridge);
    await adapter.signOut(LAN.id, new AbortController().signal);
    expect(host.calls.find((c) => c.command === "auth_sign_out")?.args).toEqual({ accountId: LAN.id });
    expect(adapter.getSession()).toEqual({ status: "signed-out" });
  });

  it("relays typed requests and turns host errors into client errors", async () => {
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_agents: () => ({ agents: [] }),
      client_workspaces: reject({
        code: "TENANT_ACCESS_REVOKED",
        message: "Your access was suspended.",
        details: { relay_code: "membership_suspended" },
      }),
      client_stream: (args) => {
        channelArg<unknown>(args, "onEvent").send({ event: "chat.started", data: { run_id: "r1" } });
      },
    });
    const { relay } = await createDesktopSession(host.bridge);
    await expect(relay.agents("ws_acme")).resolves.toEqual({ agents: [] });
    expect(host.calls.at(-1)?.args).toEqual({ workspaceId: "ws_acme" });

    const error = await relay.workspaces().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(classifyError(error).kind).toBe("not-member");

    const frames: unknown[] = [];
    await relay.stream({ workspaceId: "ws_acme", message: "hi" }, (f) => frames.push(f));
    expect(frames).toEqual([{ event: "chat.started", data: { run_id: "r1" } }]);
    expect(host.calls.at(-1)?.args).toMatchObject({ request: { workspaceId: "ws_acme", message: "hi" } });
  });

  it("marks a relay call the server never answered, keeping the host's code and its meaning", async () => {
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_agents: reject({ code: "UNAVAILABLE", message: "The server could not be reached.", details: { relay_code: "no_answer" } }),
      client_stream: reject({ code: "INTERNAL", message: "No answer; the outcome is unknown.", details: { relay_code: "no_answer" } }),
      client_workspaces: reject({ code: "UNAVAILABLE", message: "busy", details: { relay_code: "internal", status: 503 } }),
    });
    const { relay } = await createDesktopSession(host.bridge);
    const read = await relay.agents("ws_acme").catch((e: unknown) => e);
    expect(read).toBeInstanceOf(NoAnswerError);
    expect(isNoAnswer(read)).toBe(true);
    expect(classifyError(read)).toMatchObject({ kind: "unavailable", code: "UNAVAILABLE" });
    // A chat turn with no answer keeps its unknown outcome.
    const turn = await relay.stream({ workspaceId: "ws_acme", message: "hi" }, () => {}).catch((e: unknown) => e);
    expect(isNoAnswer(turn)).toBe(true);
    expect(classifyError(turn)).toMatchObject({ kind: "unknown", code: "INTERNAL" });
    // The server's own failure is not marked.
    expect(isNoAnswer(await relay.workspaces().catch((e: unknown) => e))).toBe(false);
  });

  it("names an answer that came but could not be read as the web client does, not as no answer", async () => {
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_agents: reject({
        code: "UNAVAILABLE",
        message: "The server gave an unexpected answer.",
        details: { relay_code: "unexpected_answer" },
      }),
      client_stream: reject({
        code: "INTERNAL",
        message: "The server's answer could not be read; the outcome is unknown.",
        details: { relay_code: "unexpected_answer" },
      }),
    });
    const { relay } = await createDesktopSession(host.bridge);
    const read = await relay.agents("ws_acme").catch((e: unknown) => e);
    expect(clientReasonOf(read)).toBe("unexpected-answer");
    expect(isNoAnswer(read)).toBe(false);
    expect(classifyError(read)).toMatchObject({ kind: "unavailable", code: "UNAVAILABLE" });
    const turn = await relay.stream({ workspaceId: "ws_acme", message: "hi" }, () => {}).catch((e: unknown) => e);
    expect(clientReasonOf(turn)).toBe("unexpected-answer");
    expect(classifyError(turn)).toMatchObject({ kind: "unknown", code: "INTERNAL" });
  });

  it.each([
    "Command client_cancel not allowed by ACL",
    "command client_unknown not found",
    "invalid args `request` for command `client_sessions`: missing field `workspaceId`",
  ])("keeps the IPC layer's refusal %j a plain, non-retryable error, never a no-answer", async (refusal) => {
    const host = fakeHost({ auth_session: () => signedIn(1), client_sessions: () => Promise.reject(refusal) });
    const { relay } = await createDesktopSession(host.bridge);
    const error = await relay.sessions({ workspaceId: "ws_acme" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).not.toBeInstanceOf(NoAnswerError);
    expect(error).toMatchObject({ code: "", message: refusal });
    expect(isNoAnswer(error)).toBe(false);
    expect(classifyError(error, { operation: "read" })).toMatchObject({ kind: "unknown", retryable: false });
  });

  /** A host answer the test settles by hand. */
  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  const READS: [string, string, (relay: ClientRelay, signal?: AbortSignal) => Promise<unknown>][] = [
    ["workspaces", "client_workspaces", (relay, signal) => relay.workspaces({ signal })],
    ["agents", "client_agents", (relay, signal) => relay.agents("ws_acme", { signal })],
    ["sessions", "client_sessions", (relay, signal) => relay.sessions({ workspaceId: "ws_acme" }, { signal })],
    ["history", "client_history", (relay, signal) => relay.history({ workspaceId: "ws_acme", sessionKey: "s1" }, { signal })],
  ];

  it.each(READS)("cancels the host's %s read when the caller stops waiting", async (_name, command, call) => {
    const answer = deferred<unknown>();
    const host = fakeHost({ auth_session: () => signedIn(1), [command]: () => answer.promise, client_cancel: () => undefined });
    const { relay } = await createDesktopSession(host.bridge);
    const controller = new AbortController();
    const pending = call(relay, controller.signal);
    const requestId = host.calls.find((c) => c.command === command)?.args?.requestId;
    expect(requestId).toEqual(expect.any(String));

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(host.calls.filter((c) => c.command === "client_cancel")).toEqual([{ command: "client_cancel", args: { requestId } }]);
    // The host's late answer changes nothing.
    answer.resolve({ late: true });
    await Promise.resolve();
  });

  it("names every read apart, and leaves a finished or unsignalled read alone", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1), client_agents: () => ({ agents: [] }), client_cancel: () => undefined });
    const { relay } = await createDesktopSession(host.bridge);
    const controller = new AbortController();
    await relay.agents("ws_acme", { signal: controller.signal });
    await relay.agents("ws_acme", { signal: controller.signal });
    const ids = host.calls.filter((c) => c.command === "client_agents").map((c) => c.args?.requestId);
    expect(new Set(ids).size).toBe(2);
    // Stopping after the answer came has nothing left to cancel.
    controller.abort();
    expect(host.calls.map((c) => c.command)).not.toContain("client_cancel");
    // An already stopped read is never sent; one without a signal carries no id.
    await expect(relay.agents("ws_acme", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(host.calls.filter((c) => c.command === "client_agents")).toHaveLength(2);
    await relay.agents("ws_acme");
    expect(host.calls.at(-1)?.args).toEqual({ workspaceId: "ws_acme" });
  });

  it("makes its own request id where the WebView has no randomUUID, and rejects rather than throws without any", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1), client_agents: () => ({ agents: [] }) });
    const { relay } = await createDesktopSession(host.bridge);
    const signal = new AbortController().signal;
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(171) });
    try {
      await relay.agents("ws_acme", { signal });
      expect(host.calls.at(-1)?.args?.requestId).toBe("ab".repeat(16));
      vi.stubGlobal("crypto", undefined);
      const call = relay.agents("ws_acme", { signal });
      await expect(call).rejects.toBeInstanceOf(TypeError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("still fails a read the host refuses while its caller waits", async () => {
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_agents: reject({ code: "UNAVAILABLE", message: "The server could not be reached.", details: { relay_code: "no_answer" } }),
    });
    const { relay } = await createDesktopSession(host.bridge);
    const error = await relay.agents("ws_acme", { signal: new AbortController().signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoAnswerError);
  });

  it("never cancels a side effect, whatever a caller passes", async () => {
    const stopped = deferred<unknown>();
    const turn = deferred<undefined>();
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_abort: () => stopped.promise,
      client_stream: () => turn.promise,
      client_cancel: () => undefined,
    });
    const { relay } = await createDesktopSession(host.bridge);
    const controller = new AbortController();
    const stop = relay.abort(
      { workspaceId: "ws_acme", sessionKey: "s1" },
      // @ts-expect-error a stop takes no options: once sent it cannot be withdrawn
      { signal: controller.signal },
    );
    const sent = relay.stream(
      { workspaceId: "ws_acme", message: "hi" },
      () => {},
      // @ts-expect-error a chat turn takes no options: once sent it cannot be withdrawn
      { signal: controller.signal },
    );
    controller.abort();
    stopped.resolve({ aborted: true });
    turn.resolve(undefined);
    await expect(stop).resolves.toEqual({ aborted: true });
    await expect(sent).resolves.toBeUndefined();
    expect(host.calls.map((c) => c.command)).not.toContain("client_cancel");
    for (const call of host.calls) expect(call.args ?? {}).not.toHaveProperty("requestId");
  });

  it.each([
    ["ACCOUNT_CHANGED", "unknown"],
    ["UNAUTHENTICATED", "signed-out"],
  ])("fails a chat turn the host cut off with %s, and leaves the session to the host", async (code, kind) => {
    const host = fakeHost({
      auth_session: () => signedIn(1),
      client_stream: (args) => {
        channelArg<unknown>(args, "onEvent").send({ event: "chat.started", data: { run_id: "r1" } });
        return Promise.reject({ code, message: "cut off", details: {} });
      },
    });
    const { relay, adapter } = await createDesktopSession(host.bridge);
    const frames: unknown[] = [];
    const error = await relay.stream({ workspaceId: "ws_acme", message: "hi" }, (f) => frames.push(f)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code });
    expect(classifyError(error).kind).toBe(kind);
    expect(frames).toEqual([{ event: "chat.started", data: { run_id: "r1" } }]);
    expect(host.calls.map((c) => c.command)).not.toContain("auth_sign_out");
    expect(adapter.getSession().status).toBe("signed-in");
  });

  it("takes a sign-out and the notice that follows it as one session end", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1) });
    const { adapter, transport } = await createDesktopSession(host.bridge);
    const states: string[] = [];
    transport.onState((state) => states.push(state));
    const listener = vi.fn();
    adapter.subscribe(listener);
    host.emit(signedOut(2));
    host.emit({ generation: 3, session: { status: "signed-out", notice: "local-copy-pending" } });
    expect(adapter.getSession()).toEqual({ status: "signed-out", notice: "local-copy-pending" });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(states.every((state) => state === "signed-out")).toBe(true);
  });

  it("keeps Gateway requests unavailable while signed in", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1) });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    const error = await transport.request("agents.list").catch((e: unknown) => e);
    expect(classifyError(error).kind).toBe("unsupported");
    expect(capabilities.get("chat")).toBe("gated");
    for (const id of KEPT_FEATURE_IDS) expect(capabilities.get(id), id).toBe("gated");
  });
});

describe("app view origin", () => {
  const APP = "http://tauri.localhost";

  it("takes the origin the host serves views from", async () => {
    const host = fakeHost({ app_view_origin: () => "http://dewee-app.localhost" });
    await expect(loadAppViewOrigin(host.bridge, APP)).resolves.toBe("http://dewee-app.localhost");
    expect(host.calls).toEqual([{ command: "app_view_origin", args: undefined }]);
  });

  it("keeps panels off when the host serves no views", async () => {
    const host = fakeHost({ app_view_origin: () => null });
    await expect(loadAppViewOrigin(host.bridge, APP)).resolves.toBeNull();
  });

  it("keeps panels off when the host cannot answer", async () => {
    const host = fakeHost({ app_view_origin: reject(new Error("command app_view_origin not allowed")) });
    await expect(loadAppViewOrigin(host.bridge, APP)).resolves.toBeNull();
  });

  it("never frames views from the app's own origin", async () => {
    const host = fakeHost({ app_view_origin: () => APP });
    await expect(loadAppViewOrigin(host.bridge, APP)).resolves.toBeNull();
  });

  it("accepts nothing but one exact origin", async () => {
    for (const value of [
      "http://dewee-app.localhost/",
      "http://dewee-app.localhost/view",
      "http://dewee-app.localhost?x=1",
      "http://user@dewee-app.localhost",
      "http://DEWEE-APP.localhost",
      "http://apps.example.com",
      "javascript:alert(1)",
      "null",
      "",
      42,
      { origin: "http://dewee-app.localhost" },
    ]) {
      const host = fakeHost({ app_view_origin: () => value });
      await expect(loadAppViewOrigin(host.bridge, APP), String(value)).resolves.toBeNull();
    }
  });
});
