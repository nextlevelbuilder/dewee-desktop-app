import { SignInFailure } from "@dewee/app-core";
import {
  classifyError,
  clientReasonOf,
  isNoAnswer,
  KEPT_FEATURE_IDS,
  NoAnswerError,
  RpcError,
  relayCodeOf,
  sourceProblem,
} from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { createDesktopChat, DESKTOP_CHAT_METHODS } from "./desktop-chat";
import { createDesktopFileOpener } from "./desktop-file-opener";
import {
  type ClientRelay,
  createDesktopSession,
  type HostBridge,
  loadAppViewOrigin,
  SESSION_EVENT,
  STREAM_END,
  STREAM_END_GRACE_MS,
} from "./desktop-session";

const LAN = {
  id: "dewee.acme.example|user_lan",
  user: { id: "user_lan", name: "Lan" },
  workspace: null,
  server: "self-hosted",
  where: "dewee.acme.example",
  // As the host serializes it (`AccountView::origin`): exactly the origin, no trailing slash.
  origin: "https://dewee.acme.example",
};
/** Lan with the workspace the host opened at sign-in, for tests where the capability read must not list workspaces. */
const LAN_WS = { ...LAN, workspace: { id: "ws_acme", name: "Acme" } };
const signedIn = (generation: number, account: object = LAN) => ({ generation, session: { status: "signed-in", account } });
const signedOut = (generation: number) => ({ generation, session: { status: "signed-out" } });

type Handler = (args: Record<string, unknown> | undefined) => unknown;

/** The server's capability read with chat on and nothing else reported. */
const CHAT_ON = { contract_version: "2026-12-02", features: { chat: { state: "on" } } };

/**
 * A fake native host: commands answer from `handlers`, events go to the listener. As the
 * real host does, a chat turn's channel gets the end marker however the turn ended. The
 * capability read answers chat on unless a test gives its own handler; its calls are kept
 * apart in `capabilityReads`, so `calls` holds what the screens asked for.
 */
function fakeHost(handlers: Record<string, Handler>) {
  let emit: (payload: unknown) => void = () => {};
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const capabilityReads: (Record<string, unknown> | undefined)[] = [];
  const bridge: HostBridge = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      if (command === "client_capabilities") {
        capabilityReads.push(args);
        return ((handlers.client_capabilities ?? (() => CHAT_ON))(args) ?? null) as T;
      }
      calls.push({ command, args });
      const handler = handlers[command];
      if (!handler) throw new Error(`unexpected command ${command}`);
      try {
        return (await handler(args)) as T;
      } finally {
        if (command === "client_stream") channelArg<unknown>(args, "onEvent").send({ event: STREAM_END, data: null });
      }
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(SESSION_EVENT);
      emit = (payload) => handler(payload as T);
      return () => {
        emit = () => {};
      };
    },
    channel: <T>(onMessage: (value: T) => void) => ({ send: onMessage }),
    async invokeBytes<T>(command: string, body: Uint8Array, meta: Record<string, string>, onProgress: (value: unknown) => void) {
      const args = { meta, bytes: body, onProgress };
      calls.push({ command, args });
      const handler = handlers[command];
      if (!handler) throw new Error(`unexpected command ${command}`);
      return (await handler(args)) as T;
    },
  };
  return { bridge, calls, capabilityReads, emit: (payload: unknown) => emit(payload) };
}

const reject = (value: unknown) => () => Promise.reject(value);
const refusalOf = (relay_code: string, status: number) => ({ code: "FAILED_PRECONDITION", message: "x", details: { relay_code, status } });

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
    // The server's origin reaches the app as the host sent it, for the file-link check.
    expect(adapter.getSession()).toMatchObject({ account: { origin: "https://dewee.acme.example" } });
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

  it("asks for workspace controls only when the server it is signed in to proved it, and only for that server", async () => {
    const host = fakeHost({
      auth_session: () => signedIn(1, { ...LAN, workspace: { id: "ws_acme", name: "Acme" } }),
      auth_begin: () => LAN,
      client_capabilities: () => ({
        features: { chat: { state: "on" }, work: { state: "on", children: { task_stop: { state: "scope_required" } } } },
      }),
    });
    const { adapter, capabilities } = await createDesktopSession(host.bridge);
    const begin = async (origin: string) => {
      await adapter.begin({ ...SERVER, origin }, { signal: new AbortController().signal, onWaiting: () => {} });
      return host.calls.filter((c) => c.command === "auth_begin").at(-1)?.args?.workspaceControls;
    };
    await vi.waitFor(() => expect(capabilities.reason("task-stop")).toBe("scope-required"));
    expect(await begin(LAN.origin)).toBe(true);
    expect(await begin("https://other.example")).toBe(false);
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
    ["managed-server", "managed-server"],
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

  it.each([
    ["local-copy-pending", "local-copy-pending"],
    ["local-copy-kept", "local-copy-kept"],
    [null, undefined],
    ["record-unreadable", undefined],
    [{ notice: "local-copy-kept" }, undefined],
  ])("resolves a stored account's sign-out with what the host says is left: %j", async (answer, expected) => {
    const host = fakeHost({ auth_session: () => signedIn(1), auth_sign_out: () => answer });
    const { adapter } = await createDesktopSession(host.bridge);
    await expect(adapter.signOut("acc_other", new AbortController().signal)).resolves.toBe(expected);
    // The active session is not touched by a stored account's sign-out.
    expect(adapter.getSession()).toEqual({ status: "signed-in", account: LAN });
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
    ["run status", "client_run_status", (relay, signal) => relay.runStatus({ workspaceId: "ws_acme", sessionKey: "s1" }, { signal })],
    ["usage", "client_usage", (relay, signal) => relay.usage({ workspaceId: "ws_acme" }, { signal })],
    ["usage quota", "client_usage_quota", (relay, signal) => relay.usageQuota("ws_acme", { signal })],
    ["usage caps", "client_usage_caps", (relay, signal) => relay.usageCaps("ws_acme", { signal })],
    ["computer policy", "client_computer_policy", (relay, signal) => relay.computerPolicy("ws_acme", { signal })],
    [
      "knowledge documents",
      "client_knowledge_documents",
      (relay, signal) => relay.knowledgeDocuments({ workspaceId: "ws_acme" }, { signal }),
    ],
    [
      "knowledge document",
      "client_knowledge_document",
      (relay, signal) =>
        relay.knowledgeDocument({ workspaceId: "ws_acme", documentId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" }, { signal }),
    ],
    ["knowledge entities", "client_knowledge_entities", (relay, signal) => relay.knowledgeEntities({ workspaceId: "ws_acme" }, { signal })],
    [
      "knowledge search",
      "client_knowledge_search",
      (relay, signal) => relay.knowledgeSearch({ workspaceId: "ws_acme", query: "returns" }, { signal }),
    ],
    [
      "workspace search",
      "client_workspace_search",
      (relay, signal) => relay.workspaceSearch({ workspaceId: "ws_acme", q: "returns" }, { signal }),
    ],
    ["activity", "client_activity", (relay, signal) => relay.activity({ workspaceId: "ws_acme" }, { signal })],
    ["connectors", "client_connectors", (relay, signal) => relay.connectors("ws_acme", { signal })],
    [
      "connector",
      "client_connector",
      (relay, signal) => relay.connector({ workspaceId: "ws_acme", connectorId: "mcp_6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" }, { signal }),
    ],
    ["installed", "client_installed", (relay, signal) => relay.installed({ workspaceId: "ws_acme", kind: "skill" }, { signal })],
    ["approvals", "client_approvals", (relay, signal) => relay.approvals({ workspaceId: "ws_acme", scope: "mine" }, { signal })],
    ["work tasks", "client_work_tasks", (relay, signal) => relay.workTasks("ws_acme", { signal })],
    [
      "work task",
      "client_work_task",
      (relay, signal) => relay.workTask({ workspaceId: "ws_acme", taskId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" }, { signal }),
    ],
    ["teams", "client_teams", (relay, signal) => relay.teams("ws_acme", { signal })],
    [
      "team tasks",
      "client_team_tasks",
      (relay, signal) => relay.teamTasks({ workspaceId: "ws_acme", teamId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" }, { signal }),
    ],
    [
      "team task",
      "client_team_task",
      (relay, signal) =>
        relay.teamTask(
          { workspaceId: "ws_acme", teamId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b", taskId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b" },
          { signal },
        ),
    ],
    ["run timeline", "client_run_timeline", (relay, signal) => relay.runTimeline({ workspaceId: "ws_acme", runId: "run-1" }, { signal })],
    ["case list", "client_interactions", (relay, signal) => relay.interactions({ workspaceId: "ws_acme", kind: "approval" }, { signal })],
    [
      "case",
      "client_interaction",
      (relay, signal) => relay.interaction({ workspaceId: "ws_acme", caseId: "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b" }, { signal }),
    ],
    ["device list", "client_devices", (relay, signal) => relay.devices("ws_acme", { signal })],
    [
      "setup card list",
      "client_setup_actions",
      (relay, signal) => relay.setupActions({ workspaceId: "ws_acme", sessionKey: "s1" }, { signal }),
    ],
    ["device grant list", "client_device_grants", (relay, signal) => relay.deviceGrants("ws_acme", { signal })],
    ["DevBox list", "client_devboxes", (relay, signal) => relay.devboxes("ws_acme", { signal })],
    [
      "DevBox task list",
      "client_devbox_tasks",
      (relay, signal) => relay.devboxTasks("ws_acme", "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", { signal }),
    ],
  ];

  it.each(READS)("cancels the host's %s read when the caller stops waiting", async (_name, command, call) => {
    const answer = deferred<unknown>();
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), [command]: () => answer.promise, client_cancel: () => undefined });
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
      auth_session: () => signedIn(1, LAN_WS),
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

  it("keeps Gateway requests the relay does not serve unavailable while signed in", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS) });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    const error = await transport.request("skills.list").catch((e: unknown) => e);
    expect(classifyError(error).kind).toBe("unsupported");
    expect(host.calls.map((c) => c.command)).toEqual(["auth_session"]);
    expect(capabilities.get("approvals")).toBe("gated");
    for (const id of KEPT_FEATURE_IDS) expect(capabilities.get(id), id).toBe("gated");
  });
});

describe("desktop chat over the relay", () => {
  const WS_LAN = { ...LAN, workspace: { id: "ws_acme", name: "Acme" } };
  const MINH = { ...WS_LAN, id: "dewee.acme.example|user_minh", user: { id: "user_minh", name: "Minh" } };
  const ready =
    (generation = 1) =>
    () =>
      signedIn(generation, WS_LAN);

  /** The `agent` events a transport delivered. */
  function agentEvents(transport: { subscribe(event: string, l: (p: unknown) => void): () => void }) {
    const seen: Record<string, unknown>[] = [];
    transport.subscribe("agent", (p) => seen.push(p as Record<string, unknown>));
    return seen;
  }

  /** A chat turn the test drives: frames on the channel, then an answer from the host. */
  function hostTurn() {
    let channel: { send: (value: unknown) => void } | null = null;
    let settle: { resolve: () => void; reject: (e: unknown) => void } | null = null;
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const handler: Handler = (args) => {
      channel = channelArg<unknown>(args, "onEvent");
      open();
      return new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
    };
    return {
      handler,
      /** Resolves once the host received the turn. */
      opened,
      frame: (event: string, data: Record<string, unknown> = {}) => channel?.send({ event, data }),
      end: () => settle?.resolve(),
      fail: (error: unknown) => settle?.reject(error),
    };
  }

  const SEND = { agentId: "lan-bot", sessionKey: "s1", message: "hi" };

  it("reads this month's usage and the spend caps for the Usage screen through the host", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T15:04:05.678Z"));
    try {
      const host = fakeHost({
        auth_session: ready(),
        client_capabilities: () => ({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
        client_usage: () => ({
          from: "2026-12-01T00:00:00Z",
          currency: "USD",
          breakdown_group_by: "agent",
          total_cost: 4,
          breakdown: [{ key: "a1", total_cost: 4 }],
        }),
        client_agents: () => ({ agents: [{ key: "lan-bot", id: "a1", name: "Lan Bot" }] }),
        client_usage_caps: () => ({ policies: [], utilization: [] }),
      });
      const { transport, capabilities } = await createDesktopSession(host.bridge);
      await vi.waitFor(() => expect(capabilities.get("usage")).toBe("live"));
      expect(await transport.request("usage.summary")).toEqual({
        spent: 4,
        currency: "USD",
        periodStart: "2026-12-01T00:00:00Z",
        breakdown: [{ id: "a1", kind: "agent", amount: 4, label: "Lan Bot" }],
      });
      expect(await transport.request("quota.usage")).toEqual({ currency: "USD", monthlyCap: null, caps: [] });
      expect(host.calls.find((c) => c.command === "client_usage")?.args).toEqual({
        request: { workspaceId: "ws_acme", from: "2026-12-01T00:00:00Z", to: "2026-12-12T15:04:05Z", groupBy: "agent" },
      });
      expect(host.calls.find((c) => c.command === "client_usage_caps")?.args).toEqual({ workspaceId: "ws_acme" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads and changes the workspace Computer Use policy through the host", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_computer_policy: () => ({ preset: "adaptive" }),
      client_computer_policy_write: () => ({ preset: "strict", changed: true }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    await transport.request("computer.policy.get");
    await transport.request("computer.policy.set", { change: { preset: "strict" } });
    await expect(transport.request("computer.policy.set", { change: { preset: "off" } })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(host.calls.filter((c) => c.command.startsWith("client_computer_policy")).map((c) => [c.command, c.args])).toEqual([
      ["client_computer_policy", { workspaceId: "ws_acme" }],
      ["client_computer_policy_write", { request: { workspaceId: "ws_acme", change: { preset: "strict" } } }],
    ]);
  });

  it("reads a chosen period's usage through the host with the range the screen sends, and refuses half a range first", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
      client_usage: () => ({ from: "2026-11-01T00:00:00Z", currency: "USD", breakdown_group_by: "agent", total_cost: 7, breakdown: [] }),
      client_agents: () => ({ agents: [] }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("usage")).toBe("live"));
    expect(await transport.request("usage.summary", { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" })).toEqual({
      spent: 7,
      currency: "USD",
      periodStart: "2026-11-01T00:00:00Z",
      breakdown: [],
    });
    expect(host.calls.filter((c) => c.command === "client_usage").map((c) => c.args)).toEqual([
      { request: { workspaceId: "ws_acme", from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z", groupBy: "agent" } },
    ]);
    await expect(transport.request("usage.summary", { to: "2026-12-01T00:00:00Z" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.filter((c) => c.command === "client_usage")).toHaveLength(1);
  });

  it("hands the host's refusal of a range to the screen as an invalid request", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
      client_usage: reject({ code: "INVALID_REQUEST", message: "Not valid.", details: { relay_code: "invalid_request" } }),
      client_agents: () => ({ agents: [] }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("usage")).toBe("live"));
    const err = await transport
      .request("usage.summary", { from: "2024-01-01T00:00:00Z", to: "2026-12-01T00:00:00Z" })
      .catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind: "invalid", retryable: false });
  });

  it("keeps the Usage screen on for a member whose caps read is refused, re-reading the map at most once", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, usage: { state: "on" } } }),
      client_usage: () => ({ currency: "USD", breakdown_group_by: "agent", total_cost: 1, breakdown: [] }),
      client_usage_caps: reject({ code: "PERMISSION_DENIED", message: "No.", details: { relay_code: "forbidden" } }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("usage")).toBe("live"));
    for (let i = 0; i < 3; i++) {
      await expect(transport.request("quota.usage")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(await transport.request("usage.summary")).toMatchObject({ spent: 1 });
    }
    await vi.waitFor(() => expect(host.capabilityReads.length).toBe(2));
    expect(capabilities.get("usage")).toBe("live");
  });

  it("hands a usage refusal or the group switched off to the screen as the host reports it", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, usage: { state: "off", reason: "client_unavailable" } } }),
      client_usage_caps: reject({ code: "PERMISSION_DENIED", message: "No.", details: { relay_code: "forbidden" } }),
      client_usage: reject({ code: "NOT_IMPLEMENTED", message: "Off.", details: { relay_code: "client_unavailable" } }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(capabilities.get("usage")).toBe("gated");
    const denied = await transport.request("quota.usage").catch((e: unknown) => e);
    expect(classifyError(denied, { operation: "read" })).toMatchObject({ kind: "denied", retryable: false });
    expect(denied).toMatchObject({ code: "PERMISSION_DENIED", details: { relay_code: "forbidden" } });
    const off = await transport.request("usage.summary").catch((e: unknown) => e);
    expect(classifyError(off, { operation: "read" })).toMatchObject({ kind: "unsupported", retryable: false });
    expect(off).toMatchObject({ code: "NOT_IMPLEMENTED", details: { relay_code: "client_unavailable" } });
    // Each refusal came from the host's own command, not from a method left unmapped.
    expect(host.calls.filter((c) => c.command === "client_usage_caps")).toHaveLength(1);
    expect(host.calls.filter((c) => c.command === "client_usage")).toHaveLength(1);
  });

  it("answers usage without waiting on a slow agent list, and cancels that read", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_usage: () => ({ breakdown_group_by: "agent", total_cost: 2, breakdown: [{ key: "a1", total_cost: 2 }] }),
      client_agents: () => new Promise(() => {}),
      client_cancel: () => undefined,
    });
    const { transport } = await createDesktopSession(host.bridge);
    // Fake only the grace timer from here, so the test does not spend the second for real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answer: Promise<unknown>;
    try {
      answer = transport.request("usage.summary");
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(await answer).toEqual({ spent: 2, breakdown: [{ id: "a1", kind: "agent", amount: 2 }] });
    const agentsRead = host.calls.find((c) => c.command === "client_agents")?.args?.requestId;
    expect(host.calls).toContainEqual({ command: "client_cancel", args: { requestId: agentsRead } });
  });

  it("keeps the Usage screen gated when the sign-in was not granted the usage scope", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, usage: { state: "scope_required", reason: "scope_required" } } }),
      client_usage: reject({ code: "PERMISSION_DENIED", message: "Sign in again.", details: { relay_code: "scope_required" } }),
      client_agents: () => ({ agents: [] }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(capabilities.get("usage")).toBe("gated");
    expect(capabilities.reason("usage")).toBe("scope-required");
    const refused = await transport.request("usage.summary").catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "PERMISSION_DENIED", details: { relay_code: "scope_required" } });
    // Everything else the sign-in was granted keeps working.
    expect(await transport.request("agents.list")).toEqual({ agents: [] });
  });

  const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";

  it("reads the Knowledge documents and one document for the Knowledge screen through the host", async () => {
    const row = { id: DOC, title: "Return policy", doc_type: "markdown", scope: "personal", updated_at: "2026-12-10T08:00:00Z" };
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, knowledge: { state: "on" } } }),
      client_knowledge_documents: (args) =>
        (args?.request as { cursor?: string } | undefined)?.cursor ? { documents: [] } : { documents: [row], next_cursor: "eyJwIjoyfQ" },
      client_knowledge_document: () => ({ document: { ...row, content: "Masked ***" } }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("knowledge")).toBe("live"));
    const doc = { id: DOC, title: "Return policy", docType: "markdown", scope: "personal", updatedAt: "2026-12-10T08:00:00Z" };
    expect(await transport.request("knowledge.documents.list")).toEqual({ documents: [doc], nextCursor: "eyJwIjoyfQ" });
    expect(await transport.request("knowledge.documents.list", { filter: "personal", cursor: "eyJwIjoyfQ" })).toEqual({ documents: [] });
    expect(await transport.request("knowledge.documents.get", { documentId: DOC })).toEqual({
      document: { ...doc, content: "Masked ***" },
    });
    const sent = host.calls.filter((c) => c.command.startsWith("client_knowledge")).map((c) => [c.command, c.args?.request]);
    expect(sent).toEqual([
      ["client_knowledge_documents", { workspaceId: "ws_acme", limit: 25 }],
      ["client_knowledge_documents", { workspaceId: "ws_acme", filter: "personal", limit: 25, cursor: "eyJwIjoyfQ" }],
      ["client_knowledge_document", { workspaceId: "ws_acme", documentId: DOC }],
    ]);
  });

  it("refuses a Knowledge read with a malformed filter, cursor or document id before asking the host", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_knowledge_documents: () => ({ documents: [] }),
      client_knowledge_document: () => ({}),
    });
    const { transport } = await createDesktopSession(host.bridge);
    for (const [method, params] of [
      ["knowledge.documents.list", { filter: "private" }],
      ["knowledge.documents.list", { cursor: "a/b" }],
      ["knowledge.documents.get", { documentId: "../entities" }],
      ["knowledge.documents.get", {}],
    ] as const) {
      await expect(transport.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(host.calls.filter((c) => c.command.startsWith("client_knowledge"))).toEqual([]);
  });

  it.each([
    [{ code: "PERMISSION_DENIED", message: "No.", details: { relay_code: "forbidden" } }, "denied"],
    [{ code: "PERMISSION_DENIED", message: "Sign in again.", details: { relay_code: "scope_required" } }, "denied"],
    [{ code: "NOT_IMPLEMENTED", message: "Off.", details: { relay_code: "client_unavailable" } }, "unsupported"],
    [{ code: "NOT_FOUND", message: "Not found.", details: { relay_code: "not_found" } }, "not-found"],
  ])("hands a Knowledge refusal %j to the screen as %s, without a retry", async (error, kind) => {
    const host = fakeHost({
      auth_session: ready(),
      client_knowledge_documents: reject(error),
      client_knowledge_document: reject(error),
    });
    const { transport } = await createDesktopSession(host.bridge);
    for (const [method, params, command] of [
      ["knowledge.documents.list", undefined, "client_knowledge_documents"],
      ["knowledge.documents.get", { documentId: DOC }, "client_knowledge_document"],
    ] as const) {
      const err = await transport.request(method, params).catch((e: unknown) => e);
      expect(classifyError(err, { operation: "read" }), method).toMatchObject({ kind, retryable: false });
      expect(err).toMatchObject({ code: error.code, details: { relay_code: error.details.relay_code } });
      // The refusal came from the host's own command, not from a method left unmapped.
      expect(host.calls.filter((c) => c.command === command)).toHaveLength(1);
    }
  });

  it("searches the Knowledge Base through the host with the trimmed body, sent once", async () => {
    const hit = { document: { id: DOC, title: "Return policy", scope: "shared" }, score: 0.82 };
    const host = fakeHost({
      auth_session: ready(),
      client_knowledge_search: () => ({ results: [hit, { document: { title: "no id" } }] }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("knowledge.documents.search", { query: "  return policy\u3000", limit: 10 })).toEqual({
      results: [{ document: { id: DOC, title: "Return policy", scope: "shared" }, score: 0.82 }, null],
    });
    await transport.request("knowledge.documents.search", { query: "Lan Bình" });
    const sent = host.calls.filter((c) => c.command === "client_knowledge_search").map((c) => c.args?.request);
    expect(sent).toEqual([
      { workspaceId: "ws_acme", query: "return policy", limit: 10 },
      { workspaceId: "ws_acme", query: "Lan Bình" },
    ]);
  });

  it("refuses a Knowledge search outside the relay's rule before asking the host", async () => {
    const host = fakeHost({ auth_session: ready(), client_knowledge_search: () => ({ results: [] }) });
    const { transport } = await createDesktopSession(host.bridge);
    for (const params of [
      undefined,
      { query: "" },
      { query: "\ufeff " },
      { query: "😀".repeat(501) },
      { query: "a", limit: null },
      { query: "a", limit: 51 },
      { query: "a", filter: "team" },
    ]) {
      await expect(transport.request("knowledge.documents.search", params), JSON.stringify(params)).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      });
    }
    expect(host.calls.filter((c) => c.command === "client_knowledge_search")).toEqual([]);
  });

  it.each([
    [{ code: "PERMISSION_DENIED", message: "No.", details: { relay_code: "forbidden", status: 403 } }, "denied"],
    [{ code: "PERMISSION_DENIED", message: "Sign in again.", details: { relay_code: "scope_required", status: 403 } }, "denied"],
    [{ code: "NOT_IMPLEMENTED", message: "Off.", details: { relay_code: "client_unavailable", status: 404 } }, "unsupported"],
    [
      {
        code: "RATE_LIMITED",
        message: "Slow down.",
        retryable: true,
        retryAfterMs: 7000,
        details: { relay_code: "rate_limited", status: 429 },
      },
      "rate-limited",
    ],
    [{ code: "UNAVAILABLE", message: "Down.", details: { relay_code: "upstream_unavailable", status: 503 } }, "unavailable"],
  ])("hands a Knowledge search failure %j to the screen as %s, asking the host once", async (error, kind) => {
    const host = fakeHost({ auth_session: ready(), client_knowledge_search: reject(error) });
    const { transport } = await createDesktopSession(host.bridge);
    const err = await transport.request("knowledge.documents.search", { query: "returns" }).catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind });
    expect(err).toMatchObject({ code: error.code, details: { relay_code: error.details.relay_code } });
    if (error.code === "RATE_LIMITED") expect(err).toMatchObject({ retryAfterMs: 7000 });
    expect(host.calls.filter((c) => c.command === "client_knowledge_search")).toHaveLength(1);
  });

  it("runs the workspace search through the host with the checked body, sent once", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_workspace_search: () => ({
        sections: [
          {
            scope: "team_tasks",
            status: "ok",
            total: 1,
            total_capped: false,
            next_cursor: "c2",
            results: [{ id: "tt1", kind: "team_task", title: [{ text: "Báo giá", match: true }], open: { team_id: "team-1" } }, { id: 7 }],
          },
        ],
      }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("search.query", { q: "  bao gia ", scopes: ["team_tasks"] })).toEqual({
      sections: [
        {
          scope: "team_tasks",
          status: "ok",
          total: 1,
          totalCapped: false,
          nextCursor: "c2",
          results: [{ id: "tt1", kind: "team_task", title: [{ text: "Báo giá", match: true }], open: { team_id: "team-1" } }, null],
        },
      ],
    });
    await transport.request("search.query", { q: "bao gia", scopes: ["team_tasks"], cursor: "c2" });
    const sent = host.calls.filter((c) => c.command === "client_workspace_search").map((c) => c.args?.request);
    expect(sent).toEqual([
      { workspaceId: "ws_acme", q: "bao gia", scopes: ["team_tasks"] },
      { workspaceId: "ws_acme", q: "bao gia", scopes: ["team_tasks"], cursor: "c2" },
    ]);
    expect(DESKTOP_CHAT_METHODS.has("search.query")).toBe(true);
  });

  it("refuses a workspace search outside the relay's rule before asking the host", async () => {
    const host = fakeHost({ auth_session: ready(), client_workspace_search: () => ({ sections: [] }) });
    const { transport } = await createDesktopSession(host.bridge);
    for (const params of [undefined, { q: "a" }, { q: "ab", scopes: ["messages"] }, { q: "ab", cursor: "c" }, { q: "ab", limit: 51 }]) {
      await expect(transport.request("search.query", params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(host.calls.filter((c) => c.command === "client_workspace_search")).toEqual([]);
  });

  it.each([
    [{ code: "PERMISSION_DENIED", message: "Sign in again.", details: { relay_code: "scope_required", status: 403 } }, "denied"],
    [{ code: "NOT_IMPLEMENTED", message: "Off.", details: { relay_code: "client_unavailable", status: 404 } }, "unsupported"],
    [
      {
        code: "RATE_LIMITED",
        message: "Slow down.",
        retryable: true,
        retryAfterMs: 7000,
        details: { relay_code: "rate_limited", status: 429 },
      },
      "rate-limited",
    ],
  ])("hands a workspace search failure %j to the screen as %s, asking the host once", async (error, kind) => {
    const host = fakeHost({ auth_session: ready(), client_workspace_search: reject(error) });
    const { transport } = await createDesktopSession(host.bridge);
    const err = await transport.request("search.query", { q: "returns" }).catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind });
    expect(err).toMatchObject({ code: error.code, details: { relay_code: error.details.relay_code } });
    expect(host.calls.filter((c) => c.command === "client_workspace_search")).toHaveLength(1);
  });

  it("keeps the Knowledge screen gated when the sign-in was not granted the knowledge scope", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({
        features: { chat: { state: "on" }, knowledge: { state: "scope_required", reason: "scope_required" } },
      }),
      client_agents: () => ({ agents: [] }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(capabilities.get("knowledge")).toBe("gated");
    expect(capabilities.reason("knowledge")).toBe("scope-required");
    expect(await transport.request("agents.list")).toEqual({ agents: [] });
  });

  const MCP = `mcp_${DOC}`;

  it("reads the activity feed and the connector inventory for the Audit log and Connectors screens through the host", async () => {
    const row = {
      at: "2026-12-12T09:16:02Z",
      actor_chain: [{ kind: "agent", id: "a_1" }],
      action: "tool.call",
      target: { type: "chat" },
      outcome: "failed",
    };
    const connector = {
      id: MCP,
      kind: "mcp",
      name: "Sheets",
      transport: "stdio",
      enabled: true,
      status: "enabled",
      needs_reconnect: false,
    };
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" }, activity: { state: "on" }, connectors: { state: "on" } } }),
      client_activity: (args) =>
        (args?.request as { cursor?: string } | undefined)?.cursor ? { rows: [] } : { rows: [row], next_cursor: "eyJwIjoyfQ" },
      client_connectors: () => ({ connectors: [connector] }),
      client_installed: (args) =>
        (args?.request as { kind?: string } | undefined)?.kind === "package"
          ? { items: [], unavailable_sources: ["npm"] }
          : { items: [{ name: "pdf", version: "3", source: "workspace", status: "disabled" }], truncated: true },
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("audit")).toBe("live"));
    expect(capabilities.get("plugins")).toBe("live");
    expect(await transport.request("activity.list")).toEqual({
      rows: [
        {
          at: "2026-12-12T09:16:02Z",
          actors: [{ kind: "agent", id: "a_1" }],
          action: "tool.call",
          target: { type: "chat" },
          outcome: "failed",
        },
      ],
      nextCursor: "eyJwIjoyfQ",
    });
    expect(await transport.request("activity.list", { outcome: "failed", cursor: "eyJwIjoyfQ" })).toEqual({ rows: [] });
    expect(await transport.request("connectors.list")).toEqual({
      connectors: [{ id: MCP, kind: "mcp", name: "Sheets", transport: "stdio", enabled: true, status: "enabled", needsReconnect: false }],
    });
    expect(await transport.request("installed.list", { kind: "skill" })).toEqual({
      items: [{ name: "pdf", version: "3", source: "workspace", status: "disabled" }],
      truncated: true,
    });
    expect(await transport.request("installed.list", { kind: "package" })).toEqual({ items: [], unavailableSources: ["npm"] });
    const sent = host.calls
      .filter((c) => ["client_activity", "client_connectors", "client_installed"].includes(c.command))
      .map((c) => [c.command, c.args?.request ?? c.args?.workspaceId]);
    expect(sent).toEqual([
      ["client_activity", { workspaceId: "ws_acme", limit: 50 }],
      ["client_activity", { workspaceId: "ws_acme", outcome: "failed", limit: 50, cursor: "eyJwIjoyfQ" }],
      ["client_connectors", "ws_acme"],
      ["client_installed", { workspaceId: "ws_acme", kind: "skill" }],
      ["client_installed", { workspaceId: "ws_acme", kind: "package" }],
    ]);
  });

  const RECONNECT_KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

  const APPROVAL = {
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

  it("reads a decider's approvals workspace-wide, and a member's own read only after the server refuses the wider read", async () => {
    const forbidden = reject({
      code: "PERMISSION_DENIED",
      message: "",
      details: { relay_code: "workspace_approvals_forbidden", status: 403 },
    });
    const host = fakeHost({
      auth_session: ready(),
      client_approvals: (args) =>
        (args?.request as { scope?: string } | undefined)?.scope === "workspace" ? forbidden() : { approvals: [APPROVAL], total: 1 },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const { pending } = await transport.request<{ pending: Record<string, unknown>[] }>("exec.approval.list", {});
    expect(pending).toEqual([
      expect.objectContaining({ id: "exec-1", commandHash: "sha256:a", canDecide: false, expiresAt: 1_765_003_600_000 }),
    ]);
    expect(host.calls.filter((c) => c.command === "client_approvals").map((c) => c.args?.request)).toEqual([
      { workspaceId: "ws_acme", scope: "workspace" },
      { workspaceId: "ws_acme", scope: "mine" },
    ]);
  });

  it("reads a requester's decided approvals as their own only, one status per host read", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_approvals: (args) => {
        const { status } = (args?.request ?? {}) as { status?: string };
        const decision =
          status === "denied"
            ? { decision_reason: "Not now", resolved_at: 1_765_000_500 }
            : status === "approved"
              ? { resolved_at: 1_765_000_300 }
              : { expires_at: 1_765_000_100 };
        return { approvals: [{ ...APPROVAL, id: `row-${status}`, external_id: "", status, ...decision }], total: 1 };
      },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const { decided } = await transport.request<{ decided: Record<string, unknown>[] }>("exec.approval.decided", {});
    expect(decided.map((a) => a.id)).toEqual(["row-denied", "row-approved", "row-expired"]);
    expect(decided[0]).toMatchObject({ status: "denied", decisionReason: "Not now", canDecide: false });
    const sent = host.calls.filter((c) => c.command === "client_approvals").map((c) => c.args?.request);
    expect(sent).toHaveLength(4);
    expect(sent).toEqual(
      expect.arrayContaining(
        ["approved", "denied", "expired", "pending"].map((status) => ({ workspaceId: "ws_acme", scope: "mine", status })),
      ),
    );
  });

  it("says approvals may be cut off when the host answers a full page, whose total is the page's own length", async () => {
    let size = 100;
    const host = fakeHost({
      auth_session: ready(),
      client_approvals: () => ({ approvals: Array.from({ length: size }, () => APPROVAL), total: size }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const full = await transport.request<{ pending: unknown[]; more: boolean }>("exec.approval.list", {});
    expect(full.pending).toHaveLength(100);
    expect(full.more).toBe(true);
    size = 99;
    expect((await transport.request<{ more: boolean }>("exec.approval.list", {}, { fresh: true })).more).toBe(false);
  });

  it("decides through the host as a side effect: one command, the reviewed hash, the key, no request id", async () => {
    const host = fakeHost({ auth_session: ready(), client_approval_decide: () => ({ approval: { ...APPROVAL, status: "denied" } }) });
    const { transport } = await createDesktopSession(host.bridge);
    const answer = await transport.request("exec.approval.deny", {
      id: "exec-1",
      commandHash: "sha256:a",
      reason: " not now ",
      idempotencyKey: RECONNECT_KEY,
    });
    expect(answer).toMatchObject({ resolved: true });
    expect(host.calls.filter((c) => c.command === "client_approval_decide")).toEqual([
      {
        command: "client_approval_decide",
        args: {
          request: {
            workspaceId: "ws_acme",
            approvalId: "exec-1",
            decision: "deny",
            commandHash: "sha256:a",
            reason: "not now",
            idempotencyKey: RECONNECT_KEY,
          },
        },
      },
    ]);
    for (const params of [
      { id: "exec-1", commandHash: "sha256:a", idempotencyKey: RECONNECT_KEY },
      { id: "..", commandHash: "sha256:a", reason: "x", idempotencyKey: RECONNECT_KEY },
      { id: "exec-1", reason: "x", idempotencyKey: RECONNECT_KEY },
      { id: "exec-1", commandHash: "sha256:a", reason: "x", idempotencyKey: "retry-1" },
    ]) {
      await expect(transport.request("exec.approval.deny", params), JSON.stringify(params)).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      });
    }
    expect(host.calls.filter((c) => c.command === "client_approval_decide")).toHaveLength(1);
  });

  it("decides a workflow approval through the host without a hash, naming its type instead", async () => {
    const host = fakeHost({ auth_session: ready(), client_approval_decide: () => ({ approval: { ...APPROVAL, status: "approved" } }) });
    const { transport } = await createDesktopSession(host.bridge);
    const id = "wfnode:run-1:approve_step:1";
    await transport.request("exec.approval.approve", { id, commandHash: "", approvalType: "workflow_node", idempotencyKey: RECONNECT_KEY });
    await transport.request("exec.approval.deny", {
      id,
      commandHash: "",
      approvalType: "workflow_node",
      reason: " wrong data ",
      idempotencyKey: RECONNECT_KEY,
    });
    await transport.request("exec.approval.approve", {
      id: "wfpub:wf-1:abc:1",
      commandHash: "",
      approvalType: "workflow_publish",
      idempotencyKey: RECONNECT_KEY,
    });
    expect(host.calls.filter((c) => c.command === "client_approval_decide").map((c) => c.args?.request)).toEqual([
      { workspaceId: "ws_acme", approvalId: id, decision: "approve", approvalType: "workflow_node", idempotencyKey: RECONNECT_KEY },
      {
        workspaceId: "ws_acme",
        approvalId: id,
        decision: "deny",
        approvalType: "workflow_node",
        reason: "wrong data",
        idempotencyKey: RECONNECT_KEY,
      },
      {
        workspaceId: "ws_acme",
        approvalId: "wfpub:wf-1:abc:1",
        decision: "approve",
        approvalType: "workflow_publish",
        idempotencyKey: RECONNECT_KEY,
      },
    ]);
    // An exec_shell approval without its hash never reaches the host.
    await expect(
      transport.request("exec.approval.approve", {
        id: "exec-1",
        commandHash: "",
        approvalType: "exec_shell",
        idempotencyKey: RECONNECT_KEY,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST", clientReason: "incomplete-request" });
    expect(host.calls.filter((c) => c.command === "client_approval_decide")).toHaveLength(3);
  });

  it("tells a decision the host refused before sending from one the server refused", async () => {
    let answer: () => Promise<unknown> = () =>
      Promise.reject({ code: "INVALID_REQUEST", message: "invalid decision body", details: { relay_code: "not_sent" } });
    const host = fakeHost({ auth_session: ready(), client_approval_decide: () => answer() });
    const { transport } = await createDesktopSession(host.bridge);
    const params = { id: "exec-1", commandHash: "sha256:a", idempotencyKey: RECONNECT_KEY };
    const local = await transport.request("exec.approval.approve", params).catch((e: unknown) => e);
    expect(local).toMatchObject({ code: "INVALID_REQUEST", clientReason: "incomplete-request" });
    answer = () => Promise.reject({ code: "INVALID_REQUEST", message: "", details: { relay_code: "invalid_request", status: 400 } });
    const server = await transport.request("exec.approval.approve", params).catch((e: unknown) => e);
    expect(server).toMatchObject({ code: "INVALID_REQUEST" });
    expect((server as { clientReason?: unknown }).clientReason).toBeUndefined();
  });

  it("hands a decision conflict on with its reason code", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_approval_decide: reject({
        code: "FAILED_PRECONDITION",
        message: "",
        details: { relay_code: "approval_conflict", status: 409, reason: "already_decided" },
      }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const refused = await transport
      .request("exec.approval.approve", { id: "exec-1", commandHash: "sha256:a", idempotencyKey: RECONNECT_KEY })
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({ details: { relay_code: "approval_conflict", reason: "already_decided" } });
  });

  it("hands on the workflow's reason for refusing an approve, and carries why the read withholds approve", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_approvals: () => ({
        approvals: [{ ...APPROVAL, approve_allowed: false, approve_blocked_reason: "requester_cannot_decide" }],
        total: 1,
      }),
      client_approval_decide: reject({
        code: "FAILED_PRECONDITION",
        message: "",
        details: { relay_code: "approval_conflict", status: 409, reason: "requester_cannot_decide" },
      }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const { pending } = await transport.request<{ pending: Record<string, unknown>[] }>("exec.approval.list", {});
    expect(pending).toEqual([
      expect.objectContaining({ id: "exec-1", approveAllowed: false, approveBlockedReason: "requester_cannot_decide" }),
    ]);
    const refused = await transport
      .request("exec.approval.approve", { id: "exec-1", commandHash: "sha256:a", idempotencyKey: RECONNECT_KEY })
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({ details: { relay_code: "approval_conflict", reason: "requester_cannot_decide" } });
  });

  it("maps the person's tasks, team tasks and run steps, and checks ids before asking the host", async () => {
    const task = { id: DOC, subject: "Report", status: "running", display_state: "running", agent_key: "writer", progress_percent: 10 };
    const host = fakeHost({
      auth_session: ready(),
      client_work_tasks: () => ({ tasks: [task], has_more: true }),
      client_team_tasks: () => ({ tasks: [{ id: DOC, identifier: "T-1", subject: "x", status: "in_progress" }] }),
      client_run_timeline: () => ({ run_id: "run-1", items: [{ id: "i1", seq: 1, type: "tool_call", created_at: "t" }], has_more: true }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("native_task.list", { limit: 100 })).toEqual({
      tasks: [expect.objectContaining({ task_id: DOC, parent_agent_key: "writer" })],
      more: true,
    });
    expect(await transport.request("teams.tasks.list", { teamId: DOC })).toEqual({
      tasks: [expect.objectContaining({ id: DOC, team_id: DOC })],
      more: false,
    });
    expect(await transport.request("run.timeline.get", { runId: "run-1", limit: 200 })).toEqual({
      items: [{ id: "i1", seq: 1, item_type: "tool_call", created_at: "t" }],
      more: true,
    });
    expect(host.calls.find((c) => c.command === "client_run_timeline")?.args?.request).toEqual({
      workspaceId: "ws_acme",
      runId: "run-1",
      limit: 200,
    });
    const before = host.calls.length;
    for (const [method, params] of [
      ["native_task.get", { taskId: "abc" }],
      ["teams.tasks.list", { teamId: "../x" }],
      ["run.timeline.get", { runId: ".." }],
    ] as const) {
      await expect(transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(host.calls.length).toBe(before);
  });

  it("stops the person's own task and reviews a team task, each as one keyed host side effect", async () => {
    const closed = { id: DOC, subject: "Report", status: "failed" };
    const host = fakeHost({
      auth_session: ready(),
      client_work_task_stop: () => ({ task: { id: DOC, subject: "Mine", status: "cancelled" } }),
      client_team_task_review: (args) => {
        if ((args?.request as { decision?: string } | undefined)?.decision === "approve")
          return { task: { ...closed, status: "completed" } };
        throw {
          code: "FAILED_PRECONDITION",
          message: "",
          details: { relay_code: "action_closed", status: 409, reason: "state_changed", task: closed },
        };
      },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const key = { idempotencyKey: RECONNECT_KEY };
    const ids = { teamId: DOC, taskId: DOC, ...key };
    expect(await transport.request("native_task.stop", { taskId: DOC, ...key })).toMatchObject({ status: "cancelled" });
    expect(await transport.request("teams.tasks.approve", { ...ids, comment: " ok " })).toMatchObject({
      reviewed: true,
      task: { status: "completed", team_id: DOC },
    });
    await expect(transport.request("teams.tasks.reject", ids)).rejects.toMatchObject({
      code: "FAILED_PRECONDITION",
      details: { relay_code: "action_closed", reason: "state_changed", task: { status: "failed" } },
    });
    const sent = () => host.calls.filter((c) => c.command === "client_work_task_stop" || c.command === "client_team_task_review");
    expect(sent().map((c) => c.args)).toEqual([
      { request: { workspaceId: "ws_acme", taskId: DOC, ...key } },
      { request: { workspaceId: "ws_acme", ...ids, decision: "approve", text: "ok" } },
      { request: { workspaceId: "ws_acme", ...ids, decision: "reject" } },
    ]);
    for (const [method, params] of [
      ["native_task.stop", { taskId: DOC }],
      ["teams.tasks.approve", { ...ids, reason: "x" }],
      ["teams.tasks.reject", { ...ids, reason: "a".repeat(2001) }],
    ] as const) {
      await expect(transport.request(method, params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(sent()).toHaveLength(3);
  });

  describe("interaction cases", () => {
    const CASE = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
    const wire = (over: Record<string, unknown> = {}) => ({
      id: CASE,
      kind: "approval",
      state: "pending",
      agent_name: "Billing agent",
      action_hash: "ah-1",
      action_summary: "Send the invoice",
      can_decide: true,
      ...over,
    });

    it("lists each shown kind through its own host read, and leaves out a takeover and an exec approval", async () => {
      const host = fakeHost({
        auth_session: ready(),
        client_interactions: (args) =>
          (args?.request as { kind?: string } | undefined)?.kind === "approval"
            ? { cases: [wire(), wire({ id: DOC, action_kind: "exec.command" })] }
            : { cases: [wire({ id: "7e2b4c6d-8f0a-4b1c-9d2e-3f4a5b6c7d8e", kind: "takeover" })], truncated: true },
      });
      const { transport } = await createDesktopSession(host.bridge);
      const listed = await transport.request<{ cases: Array<Record<string, unknown>>; more: boolean }>("interaction.list", {});
      expect(listed.cases.map((c) => c.id)).toEqual([CASE]);
      expect(listed.more).toBe(true);
      expect(
        host.calls
          .filter((c) => c.command === "client_interactions")
          .map((c) => c.args?.request)
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ).toEqual([
        { workspaceId: "ws_acme", kind: "approval" },
        { workspaceId: "ws_acme", kind: "consultation" },
      ]);
    });

    it("resolves a case as one host side effect with the key and the reviewed hash, and no request id", async () => {
      const host = fakeHost({
        auth_session: ready(),
        client_interaction: () => ({ case: wire() }),
        client_interaction_resolve: () => ({ case: wire({ state: "denied" }) }),
      });
      const { transport } = await createDesktopSession(host.bridge);
      expect(await transport.request("interaction.get", { caseId: CASE })).toMatchObject({ case: { id: CASE, state: "pending" } });
      const params = { caseId: CASE, decision: "deny", expectedActionHash: "ah-1", idempotencyKey: RECONNECT_KEY };
      expect(await transport.request("interaction.resolve", params)).toMatchObject({ resolved: true, case: { state: "denied" } });
      expect(host.calls.filter((c) => c.command === "client_interaction_resolve")).toEqual([
        {
          command: "client_interaction_resolve",
          args: {
            request: { workspaceId: "ws_acme", caseId: CASE, decision: "deny", expectedActionHash: "ah-1", idempotencyKey: RECONNECT_KEY },
          },
        },
      ]);
      expect(host.calls.filter((c) => c.command === "client_cancel")).toEqual([]);
    });

    it("hands a case conflict on with its reason and the case, and refuses a malformed decision before the host", async () => {
      const host = fakeHost({
        auth_session: ready(),
        client_interaction_resolve: reject({
          code: "FAILED_PRECONDITION",
          message: "",
          details: { relay_code: "interaction_conflict", status: 409, reason: "action_mismatch", case: wire({ action_hash: "ah-2" }) },
        }),
      });
      const { transport } = await createDesktopSession(host.bridge);
      const refused = await transport
        .request("interaction.resolve", { caseId: CASE, decision: "approve", expectedActionHash: "ah-1", idempotencyKey: RECONNECT_KEY })
        .catch((e: unknown) => e);
      expect(refused).toMatchObject({
        details: { relay_code: "interaction_conflict", reason: "action_mismatch", case: { action_hash: "ah-2" } },
      });
      const before = host.calls.length;
      for (const params of [
        { caseId: CASE, decision: "approve", expectedActionHash: "ah-1" },
        { caseId: "x", decision: "approve", expectedActionHash: "ah-1", idempotencyKey: RECONNECT_KEY },
        { caseId: CASE, decision: "ask_more", expectedActionHash: "ah-1", idempotencyKey: RECONNECT_KEY },
        { caseId: CASE, decision: "respond", expectedActionHash: "ah-1", idempotencyKey: RECONNECT_KEY },
        { caseId: CASE, decision: "deny", expectedActionHash: "ah-1", response: "no", idempotencyKey: RECONNECT_KEY },
      ]) {
        await expect(transport.request("interaction.resolve", params), JSON.stringify(params)).rejects.toMatchObject({
          code: "INVALID_REQUEST",
        });
      }
      await expect(transport.request("interaction.get", { caseId: "../x" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(host.calls.length).toBe(before);
    });
  });

  it("reads the DevBoxes and one box's tasks, and refuses a malformed id before the host is asked", async () => {
    const devboxes = { devboxes: [{ id: DOC, name: "build", state: "sleeping", preset: "small" }], truncated: false };
    const host = fakeHost({ auth_session: ready(), client_devboxes: () => devboxes, client_devbox_tasks: () => ({ tasks: [] }) });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("devboxes.list", {})).toEqual(devboxes);
    expect(await transport.request("devboxes.tasks", { devboxId: DOC })).toEqual({ tasks: [] });
    const before = host.calls.length;
    for (const devboxId of [undefined, "build", `${DOC}/tasks`])
      await expect(transport.request("devboxes.tasks", { devboxId })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.length).toBe(before);
  });

  it("wakes, puts to sleep and stops a DevBox as one host side effect each, and never sends one again", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_devbox_control: reject({
        code: "FAILED_PRECONDITION",
        message: "",
        details: { relay_code: "devbox_tasks_running", status: 409 },
      }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    for (const [method, params] of [
      ["devboxes.wake", { devboxId: DOC, revision: "r1" }],
      ["devboxes.sleep", { devboxId: DOC, revision: "r1" }],
      ["devboxes.stop", { devboxId: DOC, revision: "r1", interruptTasks: true }],
    ] as const)
      await expect(transport.request(method, params)).rejects.toMatchObject({ details: { relay_code: "devbox_tasks_running" } });
    const asked = (action: string) => ({ workspaceId: "ws_acme", devboxId: DOC, action, revision: "r1" });
    expect(host.calls.filter((c) => c.command === "client_devbox_control").map((c) => c.args)).toEqual([
      { request: asked("wake") },
      { request: asked("sleep") },
      { request: { ...asked("stop"), interruptTasks: true } },
    ]);
    const before = host.calls.length;
    for (const [method, params] of [
      ["devboxes.stop", { devboxId: "build", revision: "r1" }],
      ["devboxes.stop", { devboxId: DOC }],
      ["devboxes.stop", { devboxId: DOC, revision: "r1", interruptTasks: false }],
      ["devboxes.wake", { devboxId: DOC, revision: "r1", interruptTasks: true }],
    ] as const)
      await expect(transport.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.length).toBe(before);
  });

  it.each([
    ["no answer came", { code: "UNAVAILABLE", message: "", details: { relay_code: "no_answer" } }, "not_sent"],
    ["the server failed", { code: "UNAVAILABLE", message: "", details: { relay_code: "internal", status: 503 } }, "not_sent"],
    ["the sign-in ended", { code: "UNAUTHENTICATED", message: "", details: { relay_code: "x" } }, "x"],
  ])("says a DevBox action was not sent when the workspace could not be read first: %s", async (_label, failure, relayCode) => {
    const host = fakeHost({ auth_session: () => signedIn(1, LAN), client_workspaces: reject(failure), client_devbox_control: () => ({}) });
    const { transport } = await createDesktopSession(host.bridge);
    const failed = await transport.request("devboxes.stop", { devboxId: DOC, revision: "r1" }).catch((e: unknown) => e);
    expect(relayCodeOf(failed)).toBe(relayCode);
    expect(failed).toMatchObject({ code: failure.code });
    expect(host.calls.filter((c) => c.command === "client_devbox_control")).toEqual([]);
  });

  it("reads devices and their grants, and revokes each as one keyed host side effect with no request id", async () => {
    const devices = { devices: [{ kind: "browser", id: DOC, name: "Chrome", state: "online" }] };
    const host = fakeHost({
      auth_session: ready(),
      client_devices: () => devices,
      client_device_grants: () => ({ grants: [] }),
      client_device_revoke: () => ({ device: { id: DOC, state: "revoked" } }),
      client_device_grant_revoke: reject({ code: "UNAVAILABLE", message: "", retryable: true }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("browser.device.list", {})).toEqual(devices);
    expect(await transport.request("devices.grants.list", {})).toEqual({ grants: [] });
    expect(await transport.request("devices.revoke", { deviceId: DOC, idempotencyKey: RECONNECT_KEY })).toEqual({
      device: { id: DOC, state: "revoked" },
    });
    // An unknown outcome is handed on, never sent again.
    await expect(transport.request("devices.grants.revoke", { grantId: DOC, idempotencyKey: RECONNECT_KEY })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(host.calls.filter((c) => c.command.endsWith("_revoke"))).toEqual([
      { command: "client_device_revoke", args: { request: { workspaceId: "ws_acme", deviceId: DOC, idempotencyKey: RECONNECT_KEY } } },
      { command: "client_device_grant_revoke", args: { request: { workspaceId: "ws_acme", grantId: DOC, idempotencyKey: RECONNECT_KEY } } },
    ]);
    const before = host.calls.length;
    for (const [method, params] of [
      ["devices.revoke", { deviceId: "grants", idempotencyKey: RECONNECT_KEY }],
      ["devices.revoke", { deviceId: DOC }],
      ["devices.grants.revoke", { grantId: "../x", idempotencyKey: RECONNECT_KEY }],
      ["devices.grants.revoke", { grantId: DOC, idempotencyKey: "revoke-1" }],
    ] as const)
      await expect(transport.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.length).toBe(before);
  });

  it("routes room replies through the signed-in native host and refuses substituted workspace IDs", async () => {
    const host = fakeHost({ auth_session: ready(), client_room: () => ({ replayed: false }) });
    const { transport } = await createDesktopSession(host.bridge);
    const params = { room_id: DOC, body_md: "Hello", client_message_id: "one", reply_to_message_id: DOC };
    expect(await transport.request("collab.send", params)).toEqual({ replayed: false });
    await expect(transport.request("collab.send", { ...params, workspace_id: "other" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.filter((c) => c.command === "client_room")).toEqual([
      { command: "client_room", args: { request: { workspaceId: "ws_acme", op: "send", params } } },
    ]);
  });

  it("sends an agent change to the host once, with its key, and only from known fields", async () => {
    const key = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const pending = { approval: { approval_id: DOC } };
    const host = fakeHost({ auth_session: ready(), client_agent_change: () => pending });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("agents.create", { body: { name: "Ledger" }, idempotencyKey: key })).toEqual(pending);
    await transport.request("agents.tools.write", { agentId: "helper", body: { validate_only: true }, idempotencyKey: key });
    const sent = () => host.calls.filter((c) => c.command === "client_agent_change").map((c) => c.args);
    expect(sent()).toEqual([
      { request: { workspaceId: "ws_acme", body: { name: "Ledger" }, idempotencyKey: key } },
      { request: { workspaceId: "ws_acme", agentId: "helper", body: { validate_only: true }, idempotencyKey: key } },
    ]);
    await expect(
      transport.request("agents.create", { body: { name: "Ledger", provider: "x" }, idempotencyKey: key }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(sent()).toHaveLength(2);
  });

  it("lists setup cards, answers one as one host side effect, and hands the answer over as an empty turn", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_setup_actions: () => ({ actions: [] }),
      client_setup_action_respond: reject({ code: "INTERNAL", message: "", details: { relay_code: "decision_outcome_unknown" } }),
      client_stream: reject({ code: "INVALID_REQUEST", message: "", details: { relay_code: "conflict" } }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("setup.actions.list", { sessionKey: "s1" })).toEqual({ actions: [] });
    await expect(transport.request("setup.actions.respond", { actionId: DOC, response: { decision: "confirm" } })).rejects.toMatchObject({
      code: "INTERNAL",
      details: { relay_code: "decision_outcome_unknown" },
    });
    await transport.request("chat.send", { agentId: "helper", sessionKey: "s1", message: "", setupActionId: DOC }).catch(() => undefined);
    expect(host.calls.filter((c) => c.command === "client_setup_action_respond")).toEqual([
      {
        command: "client_setup_action_respond",
        args: { request: { workspaceId: "ws_acme", actionId: DOC, response: { decision: "confirm" } } },
      },
    ]);
    expect(host.calls.find((c) => c.command === "client_stream")?.args).toMatchObject({
      request: { workspaceId: "ws_acme", message: "", agentKey: "helper", sessionKey: "s1", setupActionId: DOC },
    });
    const before = host.calls.length;
    for (const [method, params] of [
      ["setup.actions.list", {}],
      ["setup.actions.respond", { actionId: DOC, response: { secret: "x" } }],
      ["chat.send", { agentId: "helper", sessionKey: "s1", message: "" }],
      ["chat.send", { agentId: "helper", message: "", setupActionId: DOC }],
    ] as const)
      await expect(transport.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.length).toBe(before);
  });

  it("reconnects a connector through the host as a side effect: one command, the key, no request id", async () => {
    const link = `https://dewee.acme.example/workspaces/ws_acme/mcp/${DOC}?tab=credentials`;
    const host = fakeHost({
      auth_session: ready(),
      client_connector_reconnect: () => ({ handoff_url: link, expires_at: "2026-12-13T05:10:00.000Z" }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("connectors.reconnect", { connectorId: MCP, idempotencyKey: RECONNECT_KEY })).toEqual({
      handoffUrl: link,
      expiresAt: "2026-12-13T05:10:00.000Z",
    });
    const sent = host.calls.filter((c) => c.command === "client_connector_reconnect");
    // No `requestId`: once sent it cannot be cancelled, and nothing here sends it again.
    expect(sent).toEqual([
      {
        command: "client_connector_reconnect",
        args: { request: { workspaceId: "ws_acme", connectorId: MCP, idempotencyKey: RECONNECT_KEY } },
      },
    ]);
    expect(host.calls.filter((c) => c.command === "client_cancel")).toEqual([]);
  });

  it("refuses a reconnect with a malformed id or key before asking the host, and hands the host's refusal on unchanged", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_connector_reconnect: reject({
        code: "UNAVAILABLE",
        message: "The server's reconnect link is not on this server or its console, so it was not opened.",
        details: { relay_code: "handoff_refused" },
      }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    for (const params of [
      {},
      { connectorId: MCP },
      { connectorId: ` ${MCP}`, idempotencyKey: RECONNECT_KEY },
      { connectorId: MCP, idempotencyKey: "retry-1" },
    ]) {
      await expect(transport.request("connectors.reconnect", params), JSON.stringify(params)).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      });
    }
    expect(host.calls.filter((c) => c.command === "client_connector_reconnect")).toEqual([]);
    const refused = await transport
      .request("connectors.reconnect", { connectorId: MCP, idempotencyKey: RECONNECT_KEY })
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "UNAVAILABLE", details: { relay_code: "handoff_refused" } });
    expect(host.calls.filter((c) => c.command === "client_connector_reconnect")).toHaveLength(1);
  });

  it("reads an image an agent delivered as raw bytes through the host, which saves nothing", async () => {
    const request = { workspaceId: "ws_acme", sessionKey: "agent:super-agent:app:direct:u_1", path: "/v1/files/app/u_1/chart.png" };
    const png = Uint8Array.from("\x89PNG\r\n\x1a\nIHDR", (c) => c.charCodeAt(0));
    let answer: unknown;
    const host = fakeHost({ auth_session: ready(), client_chat_file_image: () => answer });
    const { transport } = await createDesktopSession(host.bridge);
    const calls = () => host.calls.filter((c) => c.command === "client_chat_file_image");
    // An ArrayBuffer, or an array of numbers from Tauri's fallback bridge.
    for (answer of [png.buffer, [...png]]) {
      const blob = await transport.request<Blob>("chat.file.image", request);
      expect(blob.type).toBe("image/png");
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(png);
    }
    expect(calls()[0]?.args).toMatchObject({ request });
    for (answer of [new TextEncoder().encode("<svg/>").buffer, "data", null, { outcome: "opened" }]) {
      await expect(transport.request("chat.file.image", request)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    const asked = calls().length;
    await expect(transport.request("chat.file.image", { ...request, workspaceId: "ws_other" })).rejects.toMatchObject({
      details: { relayCode: "file_other_workspace" },
    });
    await expect(transport.request("chat.file.image", { ...request, path: "/v1/files/a/../b" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(calls()).toHaveLength(asked);
    expect(host.calls.some((c) => c.command === "client_chat_file_open")).toBe(false);
  });

  it("cancels an image read in the host when the conversation stops waiting for it", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_chat_file_image: () => new Promise(() => {}),
      client_cancel: () => undefined,
    });
    const { transport } = await createDesktopSession(host.bridge);
    const stop = new AbortController();
    const read = transport.request(
      "chat.file.image",
      { workspaceId: "ws_acme", sessionKey: "agent:super-agent:app:direct:u_1", path: "/v1/files/a.png" },
      { signal: stop.signal },
    );
    const refused = expect(read).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(host.calls.some((c) => c.command === "client_chat_file_image")).toBe(true));
    stop.abort();
    await refused;
    const requestId = host.calls.find((c) => c.command === "client_chat_file_image")?.args?.requestId;
    expect(requestId).toBeTruthy();
    expect(host.calls.filter((c) => c.command === "client_cancel")).toEqual([{ command: "client_cancel", args: { requestId } }]);
  });

  it("opens an agent's file through the host, which answers only the saved name and what it did", async () => {
    const path = "/v1/files/app/u_1/q3%20final.pdf";
    const sessionKey = "agent:super-agent:app:direct:u_1";
    const host = fakeHost({
      auth_session: ready(),
      client_chat_file_open: () => ({ filename: "q3 final.pdf", outcome: "opened" }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const open = createDesktopFileOpener(transport);
    expect(await open({ workspaceId: "ws_acme", sessionKey, path, label: "Q3" })).toEqual({ outcome: "opened", filename: "q3 final.pdf" });
    expect(host.calls.filter((c) => c.command === "client_chat_file_open")).toEqual([
      { command: "client_chat_file_open", args: { request: { workspaceId: "ws_acme", sessionKey, path } } },
    ]);
    // A path it would not send, or a click from another workspace, never reaches the host.
    for (const params of [
      { workspaceId: "ws_acme", sessionKey, path: "https://evil.example/v1/files/a.pdf" },
      { workspaceId: "ws_acme", sessionKey, path: "/v1/files/a/../b" },
      { workspaceId: "ws_acme", sessionKey: "a/b", path },
    ]) {
      await expect(transport.request("chat.file.open", params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    await expect(transport.request("chat.file.open", { workspaceId: "ws_other", sessionKey, path })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
      details: { relayCode: "file_other_workspace" },
    });
    expect(host.calls.filter((c) => c.command === "client_chat_file_open")).toHaveLength(1);
  });

  it("hands the host's refusal of a file open on unchanged, and refuses an answer it does not expect", async () => {
    const path = "/v1/files/app/u_1/q3.pdf";
    const sessionKey = "agent:super-agent:app:direct:u_1";
    let answer: () => unknown = reject({ code: "NOT_FOUND", message: "Gone.", details: { relay_code: "file_not_found", status: 404 } });
    const host = fakeHost({ auth_session: ready(), client_chat_file_open: () => answer() });
    const { transport } = await createDesktopSession(host.bridge);
    const request = { workspaceId: "ws_acme", sessionKey, path };
    await expect(transport.request("chat.file.open", request)).rejects.toMatchObject({
      code: "NOT_FOUND",
      details: { relay_code: "file_not_found" },
    });
    answer = () => ({ filename: "q3.pdf", outcome: "executed" });
    await expect(transport.request("chat.file.open", request)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    answer = () => ({ filename: "q3.exe", outcome: "revealed", unmarked: "yes" });
    await expect(transport.request("chat.file.open", request)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("passes on that a file shown in its folder lacks the mark of a download", async () => {
    const path = "/v1/files/app/u_1/q3.exe";
    const sessionKey = "agent:super-agent:app:direct:u_1";
    const host = fakeHost({
      auth_session: ready(),
      client_chat_file_open: () => ({ filename: "q3.exe", outcome: "revealed", unmarked: true }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const open = createDesktopFileOpener(transport);
    expect(await open({ workspaceId: "ws_acme", sessionKey, path, label: "Q3" })).toEqual({
      outcome: "revealed",
      filename: "q3.exe",
      unmarked: true,
    });
  });

  it("refuses an activity or installed read with a malformed outcome, cursor or kind before asking the host", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_activity: () => ({ rows: [] }),
      client_installed: () => ({ items: [] }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    for (const [method, params] of [
      ["activity.list", { outcome: "allowed" }],
      ["activity.list", { cursor: "a/b" }],
      ["installed.list", {}],
      ["installed.list", { kind: "plugin" }],
    ] as const) {
      await expect(transport.request(method, params), JSON.stringify(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(host.calls.filter((c) => c.command === "client_activity" || c.command === "client_installed")).toEqual([]);
  });

  it.each([
    [{ code: "PERMISSION_DENIED", message: "No.", details: { relay_code: "forbidden", status: 403 } }, "denied"],
    [{ code: "PERMISSION_DENIED", message: "Sign in again.", details: { relay_code: "scope_required", status: 403 } }, "denied"],
    [{ code: "NOT_IMPLEMENTED", message: "Off.", details: { relay_code: "client_unavailable", status: 404 } }, "unsupported"],
  ])("hands an activity or connectors refusal %j to the screen as %s, without a retry", async (error, kind) => {
    const host = fakeHost({
      auth_session: ready(),
      client_activity: reject(error),
      client_connectors: reject(error),
      client_installed: reject(error),
    });
    const { transport } = await createDesktopSession(host.bridge);
    for (const [method, params, command] of [
      ["activity.list", undefined, "client_activity"],
      ["connectors.list", undefined, "client_connectors"],
      ["installed.list", { kind: "package" }, "client_installed"],
    ] as const) {
      const err = await transport.request(method, params).catch((e: unknown) => e);
      expect(classifyError(err, { operation: "read" }), method).toMatchObject({ kind, retryable: false });
      expect(err).toMatchObject({ code: error.code, details: { relay_code: error.details.relay_code } });
      // The refusal came from the host's own command, not from a method left unmapped.
      expect(host.calls.filter((c) => c.command === command)).toHaveLength(1);
    }
  });

  it("reads the trace behind an activity row through its own host command, mapped for the trace view", async () => {
    const span = {
      id: "s1",
      type: "hook",
      name: "<i>policy</i>",
      status: "ok",
      started_at: "2026-12-12T09:16:02Z",
      duration_ms: 3,
      hook: { decision: "deny" },
    };
    const host = fakeHost({
      auth_session: ready(),
      client_trace: () => ({ trace: { id: DOC, status: "error", stop_reason: null, span_count: 1, spans: [span, "x"] } }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    expect(await transport.request("activity.trace.get", { traceId: DOC })).toEqual({
      trace: {
        id: DOC,
        status: "error",
        spanCount: 1,
        spans: [
          {
            id: "s1",
            type: "hook",
            name: "<i>policy</i>",
            status: "ok",
            startedAt: "2026-12-12T09:16:02Z",
            durationMs: 3,
            hook: { decision: "deny" },
          },
          null,
        ],
      },
    });
    expect(host.calls.filter((c) => c.command === "client_trace").map((c) => c.args?.request)).toEqual([
      { workspaceId: "ws_acme", traceId: DOC },
    ]);
  });

  it("refuses a trace read whose id is not a bare UUID before asking the host", async () => {
    const host = fakeHost({ auth_session: ready(), client_trace: () => ({ trace: { id: DOC, spans: [] } }) });
    const { transport } = await createDesktopSession(host.bridge);
    for (const params of [
      undefined,
      { traceId: "" },
      { traceId: ` ${DOC}` },
      { traceId: `${DOC}\u3000` },
      { traceId: `\uFEFF${DOC}` },
      { traceId: `${DOC}\n` },
      { traceId: `${DOC}/spans` },
      { traceId: "../agents" },
    ]) {
      await expect(transport.request("activity.trace.get", params), JSON.stringify(params)).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      });
    }
    expect(host.calls.filter((c) => c.command === "client_trace")).toEqual([]);
  });

  it.each([
    [{ code: "PERMISSION_DENIED", message: "No.", details: { relay_code: "forbidden", status: 403 } }, "denied"],
    [{ code: "PERMISSION_DENIED", message: "Sign in again.", details: { relay_code: "scope_required", status: 403 } }, "denied"],
    [{ code: "NOT_FOUND", message: "Not found.", details: { relay_code: "not_found", status: 404 } }, "not-found"],
    [{ code: "NOT_IMPLEMENTED", message: "Off.", details: { relay_code: "client_unavailable", status: 404 } }, "unsupported"],
  ])("hands a trace refusal %j to the screen as %s, without a retry", async (error, kind) => {
    const host = fakeHost({ auth_session: ready(), client_trace: reject(error) });
    const { transport } = await createDesktopSession(host.bridge);
    const err = await transport.request("activity.trace.get", { traceId: DOC }).catch((e: unknown) => e);
    expect(classifyError(err, { operation: "read" })).toMatchObject({ kind, retryable: false });
    expect(err).toMatchObject({ code: error.code, details: { relay_code: error.details.relay_code } });
    expect(host.calls.filter((c) => c.command === "client_trace")).toHaveLength(1);
  });

  it("keeps the Audit log and Connectors screens gated when the sign-in was not granted their scopes", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({
        features: {
          chat: { state: "on" },
          activity: { state: "scope_required", reason: "scope_required" },
          connectors: { state: "scope_required", reason: "scope_required" },
        },
      }),
      client_agents: () => ({ agents: [] }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    for (const id of ["audit", "plugins"] as const) {
      expect(capabilities.get(id)).toBe("gated");
      expect(capabilities.reason(id)).toBe("scope-required");
    }
    expect(await transport.request("agents.list")).toEqual({ agents: [] });
  });

  const STORED = { path: "/uploads/u1/notes.txt", filename: "notes.txt", mime_type: "text/plain" };

  it("uploads a chat file's bytes through the host, never a path, and answers the reference", async () => {
    let progress: (value: unknown) => void = () => {};
    const host = fakeHost({
      auth_session: ready(),
      client_upload: (args) => {
        progress = args?.onProgress as (value: unknown) => void;
        progress({ sent: 2, total: 5 });
        progress({ sent: "x", total: 5 });
        progress({ sent: 5, total: 5 });
        return STORED;
      },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const seen: [number, number][] = [];
    const file = new Blob(["hello"]);
    const ref = await transport.request("chat.media.upload", { file, fileName: "notes.txt" }, { onProgress: (s, t) => seen.push([s, t]) });
    expect(ref).toEqual({ path: STORED.path, filename: STORED.filename, mimeType: "text/plain" });
    expect(seen).toEqual([
      [2, 5],
      [5, 5],
    ]);
    const call = host.calls.find((c) => c.command === "client_upload");
    const meta = call?.args?.meta as Record<string, string>;
    expect(meta.workspace).toBe("ws_acme");
    expect(meta.name).toBe("notes.txt");
    expect(meta.request).toMatch(/\S/);
    expect(Object.keys(meta).sort()).toEqual(["name", "request", "workspace"]);
    expect(new TextDecoder().decode(call?.args?.bytes as Uint8Array)).toBe("hello");
  });

  it("cancels an upload in the host under its request id when its signal aborts", async () => {
    const host = fakeHost({ auth_session: ready(), client_upload: () => new Promise(() => {}), client_cancel: () => undefined });
    const { transport } = await createDesktopSession(host.bridge);
    const controller = new AbortController();
    const upload = transport.request("chat.media.upload", { file: new Blob(["a"]), fileName: "a.txt" }, { signal: controller.signal });
    await vi.waitFor(() => expect(host.calls.some((c) => c.command === "client_upload")).toBe(true));
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: "AbortError" });
    const meta = host.calls.find((c) => c.command === "client_upload")?.args?.meta as Record<string, string>;
    expect(host.calls.find((c) => c.command === "client_cancel")?.args).toEqual({ requestId: meta.request });
  });

  it("sends nothing to the host for a file outside the bounds, and explains a refusal", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_upload: reject({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 7000 }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    await expect(transport.request("chat.media.upload", { file: new Blob([]), fileName: "a.txt" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(host.calls.some((c) => c.command === "client_upload")).toBe(false);
    await expect(transport.request("chat.media.upload", { file: new Blob(["a"]), fileName: "a.txt" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryAfterMs: 7000,
    });
  });

  it("names a turn's files in its request, and a plain turn names none", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_stream: (args) => channelArg<unknown>(args, "onEvent").send({ event: "chat.started", data: { run_id: "r1" } }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const ref = { path: STORED.path, filename: STORED.filename, mimeType: "text/plain" };
    await transport.request("chat.send", { ...SEND, media: [ref] });
    await transport.request("chat.send", { ...SEND, media: [] });
    await expect(transport.request("chat.send", { ...SEND, media: [{ path: "/a" }] })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    const requests = host.calls.filter((c) => c.command === "client_stream").map((c) => c.args?.request);
    expect(requests).toEqual([
      { workspaceId: "ws_acme", message: "hi", agentKey: "lan-bot", sessionKey: "s1", media: [STORED] },
      { workspaceId: "ws_acme", message: "hi", agentKey: "lan-bot", sessionKey: "s1" },
    ]);
  });

  it("turns chat, agents and conversations on only while someone is signed in and the server says so", async () => {
    const host = fakeHost({ auth_session: () => signedOut(1), client_agents: () => ({ agents: [] }) });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    for (const id of ["chat", "agents", "sessions"] as const) expect(capabilities.get(id), id).toBe("gated");
    expect(capabilities.reason("chat")).toBe("signed-out");
    await expect(transport.request("agents.list")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(host.calls.map((c) => c.command)).toEqual(["auth_session"]);
    expect(host.capabilityReads).toEqual([]);

    host.emit(signedIn(2, WS_LAN));
    // Nothing is on while the read is out.
    expect([capabilities.get("chat"), capabilities.reason("chat")]).toEqual(["gated", "pending"]);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    for (const id of ["agents", "sessions"] as const) expect(capabilities.get(id), id).toBe("live");
    expect(host.capabilityReads).toEqual([{ workspaceId: "ws_acme", requestId: expect.any(String) }]);
    await expect(transport.request("agents.list")).resolves.toEqual({ agents: [] });

    host.emit(signedOut(3));
    expect([capabilities.get("chat"), capabilities.reason("chat")]).toEqual(["gated", "signed-out"]);
  });

  it("keeps chat gated when the server's read says it is off, or cannot be read", async () => {
    let answer: () => unknown = () => ({ features: { chat: { state: "off", reason: "client_unavailable" } } });
    const host = fakeHost({ auth_session: ready(), client_capabilities: () => answer() });
    const { capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("off"));
    expect(capabilities.get("chat")).toBe("gated");

    // The host's code for a server that did not answer.
    answer = () => Promise.reject({ code: "UNAVAILABLE", message: "", details: { relay_code: "no_answer" } });
    host.emit(signedIn(2, MINH));
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("unreachable"));
    expect(capabilities.get("chat")).toBe("gated");

    // Try again recovers once the server answers.
    answer = () => CHAT_ON;
    capabilities.refresh();
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
  });

  it("keeps today's chat on a server whose capability route is missing, and nothing else", async () => {
    let answer: () => unknown = () => Promise.reject({ code: "UNAVAILABLE", message: "", details: { relay_code: "not_json" } });
    const host = fakeHost({ auth_session: ready(), client_capabilities: () => answer() });
    const { capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    for (const id of KEPT_FEATURE_IDS) expect(capabilities.get(id), id).toBe("gated");
    // A 404 page from an older server says the same; a body cut off does not.
    answer = () => Promise.reject({ code: "NOT_FOUND", message: "", details: { relay_code: "", status: 404 } });
    host.emit(signedIn(2, MINH));
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    answer = () => Promise.reject({ code: "UNAVAILABLE", message: "", details: { relay_code: "unexpected_answer" } });
    host.emit(signedIn(3, WS_LAN));
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("unreachable"));
    // The server's JSON `not_found` is a lost membership, never a missing route.
    answer = () => Promise.reject({ code: "NOT_FOUND", message: "", details: { relay_code: "not_found", status: 404 } });
    host.emit(signedIn(4, MINH));
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-access"));
    expect(capabilities.get("chat")).toBe("gated");
  });

  it("reads again for the account switched to, never showing the previous account's map", async () => {
    const reads: Array<(value: unknown) => void> = [];
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => new Promise((resolve) => reads.push(resolve)),
    });
    const { adapter, capabilities } = await createDesktopSession(host.bridge);
    reads[0]?.(CHAT_ON);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    const seen: string[] = [];
    adapter.subscribe(() => seen.push(`${capabilities.get("chat")}:${capabilities.reason("chat")}`));
    host.emit(signedIn(2, MINH));
    expect(seen).toEqual(["gated:pending"]);
    await vi.waitFor(() => expect(host.capabilityReads).toHaveLength(2));
    reads[1]?.({ features: { chat: { state: "forbidden" } } });
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("forbidden"));
  });

  it("reads again after a new sign-in of the same account, which may grant more", async () => {
    let chat = "scope_required";
    const host = fakeHost({
      auth_session: ready(),
      auth_begin: () => WS_LAN,
      client_capabilities: () => ({ features: { chat: { state: chat } } }),
    });
    const { adapter, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("scope-required"));
    chat = "on";
    await adapter.begin(SERVER, { signal: new AbortController().signal, onWaiting: () => {} });
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
  });

  it("reads the capabilities of the first open workspace when the account has none, and says when none is open", async () => {
    let open = false;
    let now = signedIn(1);
    const host = fakeHost({
      auth_session: () => now,
      client_workspaces: () => ({ workspaces: open ? [{ id: "ws_acme", name: "Acme", status: "ready" }] : [] }),
      auth_open_workspace: () => {
        now = signedIn(2, LAN_WS);
        host.emit(now);
      },
    });
    const { capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    expect(host.calls.map((c) => c.command)).toEqual(["auth_session", "client_workspaces"]);
    expect(host.capabilityReads).toEqual([]);
    open = true;
    capabilities.refresh();
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(host.capabilityReads).toMatchObject([{ workspaceId: "ws_acme" }]);
    expect(host.calls.filter((c) => c.command === "auth_open_workspace")).toEqual([
      { command: "auth_open_workspace", args: { workspaceId: "ws_acme", from: null } },
    ]);
  });

  it("lets a route's 403 win over a cached on, and reads the map again", async () => {
    let chat = "on";
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: chat } } }),
      client_agents: reject({ code: "PERMISSION_DENIED", message: "No", details: { relay_code: "forbidden", status: 403 } }),
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    chat = "forbidden";
    await expect(transport.request("agents.list")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await vi.waitFor(() => expect(host.capabilityReads).toHaveLength(2));
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("forbidden"));
  });

  it("reads a conversation's run status through the host once the server reports the entry", async () => {
    const key = "agent:super-agent:app:direct:u_1-1";
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on", children: { run_status: { state: "on" } } } } }),
      client_run_status: (args) => {
        const sessionKey = (args?.request as { sessionKey?: string } | undefined)?.sessionKey;
        if (sessionKey === key) return { running: true, run_id: "r1" };
        const relay_code = sessionKey === "old" ? "unsupported" : "not_found";
        return Promise.reject({ code: "NOT_FOUND", message: "No", details: { relay_code, status: 404 } });
      },
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    await vi.waitFor(() => expect(capabilities.get("run-status")).toBe("live"));
    const signal = new AbortController().signal;
    await expect(transport.request("chat.session.status", { agentId: "lan-bot", sessionKey: key }, { signal })).resolves.toEqual({
      running: true,
      run_id: "r1",
    });
    expect(host.calls.at(-1)).toEqual({
      command: "client_run_status",
      args: { request: { workspaceId: "ws_acme", sessionKey: key }, requestId: expect.any(String) },
    });
    for (const [sessionKey, relay_code] of [
      ["old", "unsupported"],
      ["gone", "not_found"],
    ])
      await expect(transport.request("chat.session.status", { sessionKey }, { signal })).rejects.toMatchObject({
        details: { relay_code },
      });
    // A key that could name another path never reaches the host.
    const before = host.calls.length;
    for (const sessionKey of ["a/b", "..", ""])
      await expect(transport.request("chat.session.status", { sessionKey }, { signal })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.length).toBe(before);
  });

  it("sends connected-source reads and steps to the host as typed requests, never a path", async () => {
    const ID = "11111111-1111-4111-8111-111111111111";
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" } } }),
      client_sources_read: () => ({ bindings: [] }),
      client_sources_step: () => ({ authorization_url: "https://accounts.google.com/x" }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const signal = new AbortController().signal;
    await transport.request("sources.events.list", { bindingId: ID, limit: 5 }, { signal });
    expect(host.calls.at(-1)).toEqual({
      command: "client_sources_read",
      args: { request: { workspaceId: "ws_acme", op: "events", bindingId: ID, limit: 5 }, requestId: expect.any(String) },
    });
    await transport.request("connectors.google.confirm", {});
    expect(host.calls.at(-1)).toEqual({
      command: "client_sources_step",
      args: { request: { workspaceId: "ws_acme", op: "google_confirm" } },
    });
    await transport.request("connectors.google.disconnect", {});
    expect(host.calls.at(-1)).toEqual({
      command: "client_sources_step",
      args: { request: { workspaceId: "ws_acme", op: "google_disconnect" } },
    });
    // A request the shared rules refuse never reaches the host.
    const before = host.calls.length;
    await expect(transport.request("sources.rows.read", { bindingId: "../x" }, { signal })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(transport.request("connectors.google.sheets.pick", { name: "x", preset: "payroll" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(host.calls.length).toBe(before);
  });

  it("reads the host's connected-source refusals into the problem the screens show", async () => {
    const refusals: Record<string, unknown> = {
      "sources.rows.read": {
        code: "FAILED_PRECONDITION",
        message: "x",
        details: { relay_code: "source_not_connected", status: 409, reason: "account_changed", owner_can_reconnect: true },
      },
      "sources.events.list": {
        code: "RATE_LIMITED",
        message: "x",
        retryAfterMs: 7000,
        details: { relay_code: "source_rate_limited", status: 429 },
      },
      "connectors.google.status": { code: "PERMISSION_DENIED", message: "x", details: { relay_code: "scope_required", status: 403 } },
    };
    let next: unknown;
    const host = fakeHost({
      auth_session: ready(),
      client_capabilities: () => ({ features: { chat: { state: "on" } } }),
      client_sources_read: () => Promise.reject(next),
      client_sources_step: () => Promise.reject(next),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const ID = "11111111-1111-4111-8111-111111111111";
    const ask = async (method: keyof typeof refusals | "connectors.google.confirm", params: object) => {
      next = method === "connectors.google.confirm" ? refusalOf("google_client_not_configured", 409) : refusals[method];
      return sourceProblem(await transport.request(method as never, params as never).catch((e: unknown) => e));
    };
    expect(await ask("sources.rows.read", { bindingId: ID })).toEqual({
      kind: "not-connected",
      reason: "account_changed",
      ownerCanReconnect: true,
    });
    expect(await ask("sources.events.list", { bindingId: ID })).toEqual({ kind: "rate-limited", retryAfterSeconds: 7 });
    expect(await ask("connectors.google.status", {})).toEqual({ kind: "sign-in-again" });
    expect(await ask("connectors.google.confirm", {})).toEqual({ kind: "not-set-up" });
  });

  it("reads agents, conversations and the newest history page in the shapes the screens read", async () => {
    const log = Array.from({ length: 3 }, (_, i) => ({
      id: `m${i}`,
      role: i ? "assistant" : "user",
      content: `t${i}`,
      created_at: "2026-12-03",
    }));
    const host = fakeHost({
      auth_session: ready(),
      client_agents: () => ({ agents: [{ key: "lan-bot", name: "Lan", status: "active", is_super: true }, { name: "no key" }] }),
      client_sessions: () => ({ sessions: [{ key: "s1", agent_key: "lan-bot", title: "Hi", updated_at: "2026-12-03", message_count: 2 }] }),
      client_history: (args) => {
        const request = args?.request as { cursor: string };
        return request.cursor === "999999999"
          ? { messages: [], next_cursor: "250" }
          : { messages: [...log, { role: "assistant", content: "x", injected: true }, { role: "tool", content: "y" }] };
      },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const signal = new AbortController().signal;
    await expect(transport.request("agents.list", undefined, { signal })).resolves.toEqual({
      agents: [{ id: "lan-bot", key: "lan-bot", name: "Lan", status: "active", isSuper: true }],
    });
    expect(host.calls.at(-1)?.args).toMatchObject({ workspaceId: "ws_acme", requestId: expect.any(String) });
    await expect(transport.request("sessions.list", undefined, { signal })).resolves.toEqual({
      sessions: [{ key: "s1", agentId: "lan-bot", title: "Hi", updatedAt: "2026-12-03", messageCount: 2 }],
    });
    expect(host.calls.at(-1)?.args?.request).toEqual({ workspaceId: "ws_acme", limit: 50 });
    const history = await transport.request<{ messages: unknown[] }>("chat.history", { agentId: "lan-bot", sessionKey: "s1" }, { signal });
    expect(history.messages).toEqual(log.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.created_at })));
    const reads = host.calls.filter((c) => c.command === "client_history").map((c) => c.args?.request);
    expect(reads).toEqual([
      { workspaceId: "ws_acme", sessionKey: "s1", cursor: "999999999", limit: 1 },
      { workspaceId: "ws_acme", sessionKey: "s1", cursor: "50", limit: 200 },
    ]);
    // Both history reads can be cancelled: each carries a request id.
    for (const read of host.calls.filter((c) => c.command === "client_history")) expect(read.args?.requestId).toEqual(expect.any(String));
  });

  it("reads older history pages and the messages since a kept start through the host", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_history: (args) => {
        const { cursor, limit } = (args?.request ?? {}) as { cursor: string; limit: number };
        if (cursor === "999999999") return { messages: [], next_cursor: "450" };
        const start = Number(cursor);
        const end = Math.min(start + limit, 450);
        const messages = Array.from({ length: end - start }, (_, k) => ({ id: `m${start + k}`, role: "user", content: "x" }));
        return { messages, next_cursor: String(end) };
      },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const reads = () => host.calls.filter((c) => c.command === "client_history").map((c) => c.args?.request);

    const newest = await transport.request<{ before?: string }>("chat.history", { agentId: "lan-bot", sessionKey: "s1" });
    expect(newest.before).toBe("250");
    const older = await transport.request<{ messages: { id: string }[]; before?: string }>("chat.history", {
      agentId: "lan-bot",
      sessionKey: "s1",
      before: newest.before,
    });
    expect(older.before).toBe("50");
    expect(older.messages[0]?.id).toBe("m50");
    expect(reads().at(-1)).toEqual({ workspaceId: "ws_acme", sessionKey: "s1", cursor: "50", limit: 200 });

    const since = await transport.request<{ messages: unknown[] }>("chat.history", { agentId: "lan-bot", sessionKey: "s1", since: "50" });
    expect(since.messages).toHaveLength(400);

    const before = host.calls.length;
    const bad = await transport.request("chat.history", { agentId: "lan-bot", sessionKey: "s1", before: "1e3" }).catch((e: unknown) => e);
    expect(clientReasonOf(bad)).toBe("incomplete-request");
    expect(host.calls).toHaveLength(before);
  });

  it("refuses a history position it never handed out before even looking up the workspace", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS) });
    const { transport } = await createDesktopSession(host.bridge);
    for (const key of ["before", "since"]) {
      const bad = await transport.request("chat.history", { agentId: "lan-bot", sessionKey: "s1", [key]: "1e3" }).catch((e: unknown) => e);
      expect(clientReasonOf(bad)).toBe("incomplete-request");
    }
    expect(host.calls.map((c) => c.command)).toEqual(["auth_session"]);
  });

  it("pages the conversation list by offset, up to the largest offset the host passes on", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_sessions: (args) => {
        const { offset = 0 } = (args?.request ?? {}) as { offset?: number };
        return { sessions: Array.from({ length: 50 }, (_, k) => ({ key: `s${offset + k}` })), total: 1_000_000 };
      },
    });
    const { transport } = await createDesktopSession(host.bridge);
    const page = (cursor?: string) =>
      transport.request<{ sessions: unknown[]; nextCursor?: string }>("sessions.list", cursor ? { cursor } : {});
    const requests = () => host.calls.filter((c) => c.command === "client_sessions").map((c) => c.args?.request);

    expect((await page()).nextCursor).toBe("50");
    expect((await page("50")).nextCursor).toBe("100");
    expect(requests()).toEqual([
      { workspaceId: "ws_acme", limit: 50 },
      { workspaceId: "ws_acme", limit: 50, offset: 50 },
    ]);
    expect((await page("99950")).nextCursor).toBe("100000");
    expect(await page("100000")).not.toHaveProperty("nextCursor");

    const before = host.calls.length;
    for (const bad of ["100001", "x", "-50"]) expect(clientReasonOf(await page(bad).catch((e: unknown) => e))).toBe("incomplete-request");
    expect(host.calls).toHaveLength(before);
  });

  it("finds the workspace when the account has none, and says so when none is open", async () => {
    let list: unknown = {
      workspaces: [
        { id: "ws_setup", status: "setting_up" },
        { id: "ws_open", status: "ready" },
      ],
    };
    let now = signedIn(1);
    let account: object = LAN;
    const become = (next: object) => {
      account = next;
      now = signedIn(now.generation + 1, next);
      host.emit(now);
    };
    const host = fakeHost({
      auth_session: () => now,
      client_workspaces: () => list,
      client_agents: () => ({ agents: [] }),
      auth_open_workspace: (args) => become({ ...account, workspace: { id: args?.workspaceId, name: "" } }),
    });
    const { adapter, transport, capabilities } = await createDesktopSession(host.bridge);
    // The capability read has the host open the workspace first; the requests below use the same one.
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(host.capabilityReads).toEqual([{ workspaceId: "ws_open", requestId: expect.any(String) }]);
    await transport.request("agents.list");
    expect(host.calls.at(-1)).toMatchObject({ command: "client_agents", args: { workspaceId: "ws_open" } });
    expect(adapter.getSession()).toMatchObject({ account: { workspace: { id: "ws_open" } } });
    // The host keeps it with the account: the list is not read again.
    await transport.request("agents.list");
    expect(host.calls.filter((c) => c.command === "client_workspaces")).toHaveLength(1);

    list = { workspaces: [] };
    become({ ...LAN, id: "other" });
    const error = await transport.request("agents.list").catch((e: unknown) => e);
    expect(clientReasonOf(error)).toBe("no-workspace");
    expect(classifyError(error, { operation: "read" })).toMatchObject({ kind: "not-found", retryable: true });

    // Only a workspace open now (active or ready) is used, as on the web.
    list = { workspaces: [{ id: "ws_setup", status: "setting_up" }] };
    become({ ...LAN, id: "third" });
    expect(clientReasonOf(await transport.request("agents.list").catch((e: unknown) => e))).toBe("no-workspace");
    list = {
      workspaces: [
        { id: "ws_setup", status: "setting_up" },
        { id: "ws_live", status: "active" },
        { id: "ws_open", status: "ready" },
      ],
    };
    await transport.request("agents.list");
    expect(host.calls.at(-1)).toMatchObject({ command: "client_agents", args: { workspaceId: "ws_live" } });
  });

  it.each([
    ["a send", "chat.send", { agentId: "lan-bot", sessionKey: "s1", message: "hi" }],
    ["a stop", "chat.abort", { sessionKey: "s1" }],
  ] as const)("sends nothing of %s when the session changed while its workspace was read", async (_name, method, args) => {
    let answer: (list: unknown) => void = () => {};
    let lists = 0;
    const host = fakeHost({
      auth_session: () => signedIn(1),
      // The capability reads find no workspace; only the request's own read is held.
      client_workspaces: () =>
        ++lists === 2
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : { workspaces: [] },
    });
    const { transport, capabilities } = await createDesktopSession(host.bridge, () => "vi");
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    const seen = agentEvents(transport);
    const pending = transport.request(method, args);
    await vi.waitFor(() => expect(host.calls.at(-1)?.command).toBe("client_workspaces"));
    host.emit(signedIn(2, { ...LAN, id: "dewee.acme.example|user_minh" }));
    answer({ workspaces: [{ id: "ws_acme", status: "ready" }] });
    // In the app's language, as the host's own account-change message is.
    await expect(pending).rejects.toMatchObject({
      code: "ACCOUNT_CHANGED",
      message: "Bạn đã chuyển tài khoản trước khi việc này được gửi, nên Dewee chưa gửi.",
    });
    // Nothing is sent, nor is a workspace opened for the account that took over.
    expect(host.calls.map((c) => c.command).filter((c) => c !== "client_workspaces")).toEqual(["auth_session"]);
    expect(seen).toEqual([]);
  });

  it("explains a revoked membership on a read and on a send", async () => {
    const revoked = {
      code: "TENANT_ACCESS_REVOKED",
      message: "Your access was suspended.",
      details: { relay_code: "membership_suspended" },
    };
    const host = fakeHost({ auth_session: ready(), client_agents: reject(revoked), client_stream: reject(revoked) });
    const { transport } = await createDesktopSession(host.bridge);
    expect(classifyError(await transport.request("agents.list").catch((e: unknown) => e)).kind).toBe("not-member");
    expect(classifyError(await transport.request("chat.send", SEND).catch((e: unknown) => e)).kind).toBe("not-member");
  });

  it("streams a turn on the agent channel and resolves once the run started", async () => {
    const turn = hostTurn();
    const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
    const { transport } = await createDesktopSession(host.bridge);
    const seen = agentEvents(transport);
    const sent = transport.request("chat.send", { ...SEND, stream: true });
    await turn.opened;
    turn.frame("chat.started", { run_id: "r1" });
    await expect(sent).resolves.toEqual({ runId: "r1", sessionKey: "s1" });
    turn.frame("message.delta", { delta: "Xin " });
    turn.frame("message.completed", { message: { content: "Xin chào" } });
    turn.frame("message.delta", { delta: "after the end" });
    turn.end();
    await vi.waitFor(() => expect(host.calls.filter((c) => c.command === "client_stream")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    const base = { runId: "r1", agentId: "lan-bot", sessionKey: "s1" };
    expect(seen).toEqual([
      { ...base, type: "run.started" },
      { ...base, type: "chunk", payload: { content: "Xin " } },
      { ...base, type: "run.completed", payload: { content: "Xin chào" } },
    ]);
    const args = host.calls.find((c) => c.command === "client_stream")?.args;
    expect(args?.request).toEqual({ workspaceId: "ws_acme", message: "hi", agentKey: "lan-bot", sessionKey: "s1" });
    expect(args).not.toHaveProperty("requestId");
  });

  it("refuses a turn whose first frame is the server's error, with its wait", async () => {
    const turn = hostTurn();
    const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
    const { transport } = await createDesktopSession(host.bridge);
    const seen = agentEvents(transport);
    const sent = transport.request("chat.send", SEND);
    await turn.opened;
    turn.frame("chat.error", { code: "rate_limited", message: "Slow down.", retry_after_seconds: 7 });
    turn.end();
    await expect(sent).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 7000, details: { relayCode: "rate_limited" } });
    expect(seen).toEqual([]);
  });

  it("leaves the outcome of a send unknown when no answer came, and never sends it again", async () => {
    const host = fakeHost({
      auth_session: ready(),
      client_stream: reject({
        code: "INTERNAL",
        message: "No answer from the server; the outcome is unknown.",
        details: { relay_code: "no_answer" },
      }),
    });
    const { transport } = await createDesktopSession(host.bridge);
    const seen = agentEvents(transport);
    const error = await transport.request("chat.send", SEND).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoAnswerError);
    expect(classifyError(error)).toMatchObject({ kind: "unknown", retryable: false, code: "INTERNAL" });
    expect(host.calls.filter((c) => c.command === "client_stream")).toHaveLength(1);
    expect(seen).toEqual([]);
  });

  it("fails a turn the server closed before it started, and reports one cut off after it did", async () => {
    const empty = hostTurn();
    const host = fakeHost({ auth_session: ready(), client_stream: empty.handler });
    const { transport } = await createDesktopSession(host.bridge);
    const seen = agentEvents(transport);
    const sent = transport.request("chat.send", SEND);
    await empty.opened;
    empty.end();
    expect(clientReasonOf(await sent.catch((e: unknown) => e))).toBe("closed-early");

    const cut = hostTurn();
    const again = fakeHost({ auth_session: ready(), client_stream: cut.handler });
    const second = await createDesktopSession(again.bridge);
    const events = agentEvents(second.transport);
    const turn = second.transport.request("chat.send", SEND);
    await cut.opened;
    cut.frame("chat.started", { run_id: "r2" });
    await turn;
    cut.fail({ code: "UNAVAILABLE", message: "The server could not be reached.", details: { relay_code: "no_answer" } });
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        type: "run.failed",
        runId: "r2",
        payload: { message: "The answer was interrupted.", interrupted: true },
      }),
    );
    expect(seen).toEqual([]);
  });

  it.each([
    ["switches account", signedIn(2, MINH)],
    ["signs out", signedOut(2)],
  ])("delivers nothing more of a running turn when the person %s", async (_name, next) => {
    const turn = hostTurn();
    const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
    const { transport } = await createDesktopSession(host.bridge);
    const seen = agentEvents(transport);
    const sent = transport.request("chat.send", SEND);
    await turn.opened;
    turn.frame("chat.started", { run_id: "r1" });
    await sent;
    host.emit(next);
    turn.frame("message.delta", { delta: "for the previous account" });
    turn.fail({ code: "ACCOUNT_CHANGED", message: "cut off", details: { relay_code: "account_changed" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.map((e) => e.type)).toEqual(["run.started"]);
  });

  it.each(["ACCOUNT_CHANGED", "UNAUTHENTICATED"])(
    "says nothing more of a running turn the host ended with %s before the session event came",
    async (code) => {
      const turn = hostTurn();
      let now: unknown = signedIn(1, WS_LAN);
      const host = fakeHost({ auth_session: () => now, client_stream: turn.handler });
      const { transport } = await createDesktopSession(host.bridge);
      const seen = agentEvents(transport);
      const sent = transport.request("chat.send", SEND);
      await turn.opened;
      turn.frame("chat.started", { run_id: "r1" });
      await sent;
      now = code === "UNAUTHENTICATED" ? signedOut(2) : signedIn(2, MINH);
      turn.fail({ code, message: "cut off", details: {} });
      await vi.waitFor(() => expect(transport.state()).toBe(code === "UNAUTHENTICATED" ? "signed-out" : "connected"));
      await vi.waitFor(() => expect(host.calls.at(-1)?.command).toBe("auth_session"));
      await new Promise((r) => setTimeout(r, 0));
      expect(seen.map((e) => e.type)).toEqual(["run.started"]);
    },
  );

  it("reports a turn the host ended as an account change as interrupted when the account stayed the same", async () => {
    const turn = hostTurn();
    let generation = 1;
    const host = fakeHost({ auth_session: () => signedIn(generation, WS_LAN), client_stream: turn.handler });
    const { transport } = await createDesktopSession(host.bridge);
    const seen = agentEvents(transport);
    const sent = transport.request("chat.send", SEND);
    await turn.opened;
    turn.frame("chat.started", { run_id: "r1" });
    await sent;
    // The host published the same account again: a new generation, the same view.
    generation = 2;
    turn.fail({ code: "ACCOUNT_CHANGED", message: "cut off", details: { relay_code: "account_changed" } });
    await vi.waitFor(() => expect(seen.map((e) => e.type)).toEqual(["run.started", "run.failed"]));
    expect(seen.at(-1)).toMatchObject({ runId: "r1", payload: { message: "The answer was interrupted." } });
  });

  it("fails a send cut off by an account switch before it started as the switch it was", async () => {
    const turn = hostTurn();
    const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
    const { transport } = await createDesktopSession(host.bridge);
    const sent = transport.request("chat.send", SEND);
    await turn.opened;
    host.emit(signedIn(2, MINH));
    turn.frame("chat.started", { run_id: "r1" });
    turn.fail({ code: "ACCOUNT_CHANGED", message: "cut off", details: { relay_code: "account_changed" } });
    const error = await sent.catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(classifyError(error).kind).toBe("unknown");
  });

  it("sends a live status read through the trusted workspace and rejects forged grant requests", async () => {
    const host = fakeHost({ auth_session: ready(), client_live: () => ({ enabled: true }) });
    const { transport } = await createDesktopSession(host.bridge);
    await expect(transport.request("live.status", {})).resolves.toEqual({ enabled: true });
    expect(host.calls.at(-1)).toEqual({
      command: "client_live",
      args: { request: { workspaceId: "ws_acme", operation: "status", body: {} } },
    });
    await expect(transport.request("live.start", { consent: false })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.filter((c) => c.command === "client_live")).toHaveLength(1);
  });

  it("stops a run as a side effect: no signal, no request id, an invalid agent left out", async () => {
    const host = fakeHost({ auth_session: ready(), client_abort: () => ({ aborted: true }), client_cancel: () => undefined });
    const { transport } = await createDesktopSession(host.bridge);
    const controller = new AbortController();
    const stop = transport.request("chat.abort", { agentId: "Not A Key", sessionKey: "s1" }, { signal: controller.signal });
    controller.abort();
    await expect(stop).resolves.toEqual({ aborted: true });
    expect(host.calls.at(-1)).toEqual({ command: "client_abort", args: { request: { workspaceId: "ws_acme", sessionKey: "s1" } } });
    expect(host.calls.map((c) => c.command)).not.toContain("client_cancel");
    await expect(transport.request("chat.abort", {})).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("refuses a send it cannot make before anything reaches the host", async () => {
    const host = fakeHost({ auth_session: ready() });
    const { transport } = await createDesktopSession(host.bridge);
    await expect(transport.request("chat.send", { ...SEND, agentId: "../x" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(transport.request("chat.send", { ...SEND, message: "" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(host.calls.map((c) => c.command)).toEqual(["auth_session"]);
  });

  describe("a new conversation", () => {
    it("starts one with a send that names no conversation, and answers the key the server made", async () => {
      const turn = hostTurn();
      const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
      const { transport } = await createDesktopSession(host.bridge);
      const seen = agentEvents(transport);
      const sent = transport.request("chat.send", { agentId: "lan-bot", message: "hi", stream: true });
      await turn.opened;
      turn.frame("chat.started", { run_id: "r1", session_key: "agent:lan-bot:app:direct:u1-x" });
      await expect(sent).resolves.toEqual({ runId: "r1", sessionKey: "agent:lan-bot:app:direct:u1-x" });
      turn.frame("message.delta", { delta: "Xin" });
      turn.end();
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      // Every event of the turn belongs to the conversation the server made.
      expect(seen.every((e) => (e as { sessionKey?: string }).sessionKey === "agent:lan-bot:app:direct:u1-x")).toBe(true);
      const args = host.calls.find((c) => c.command === "client_stream")?.args;
      expect(args?.request).toEqual({ workspaceId: "ws_acme", message: "hi", agentKey: "lan-bot" });
    });

    it("leaves the outcome unknown when the server names the new conversation outside the key rule", async () => {
      const turn = hostTurn();
      const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
      const { transport } = await createDesktopSession(host.bridge);
      const sent = transport.request("chat.send", { agentId: "lan-bot", message: "hi" });
      await turn.opened;
      turn.frame("chat.started", { run_id: "r1", session_key: "../other" });
      const error = await sent.catch((e: unknown) => e);
      expect(clientReasonOf(error)).toBe("unexpected-answer");
      expect(classifyError(error).kind).not.toBe("denied");
      turn.end();
    });

    it("answers no key when the server named none", async () => {
      const turn = hostTurn();
      const host = fakeHost({ auth_session: ready(), client_stream: turn.handler });
      const { transport } = await createDesktopSession(host.bridge);
      const sent = transport.request("chat.send", { agentId: "lan-bot", message: "hi" });
      await turn.opened;
      turn.frame("chat.started", { run_id: "r1" });
      await expect(sent).resolves.toEqual({ runId: "r1" });
      turn.end();
    });
  });
});

describe("a chat turn's end", () => {
  /** A host whose command answers before its frames arrive, as the real IPC may. */
  function earlyAnswer(sendMarker: boolean) {
    const calls: string[] = [];
    const bridge: HostBridge = {
      async invoke<T>(command: string, args?: Record<string, unknown>) {
        calls.push(command);
        if (command === "auth_session") return signedIn(1) as T;
        const channel = channelArg<unknown>(args, "onEvent");
        setTimeout(() => {
          channel.send({ event: "chat.started", data: { run_id: "r1" } });
          channel.send({ event: "message.completed", data: { message: { content: "done" } } });
          if (sendMarker) channel.send({ event: STREAM_END, data: null });
        }, 0);
        return undefined as T;
      },
      listen: async () => () => {},
      invokeBytes: () => Promise.reject(new Error("unexpected upload")),
      channel: <T>(onMessage: (value: T) => void) => ({ send: onMessage }),
    };
    return bridge;
  }

  it("settles only after the frames that follow the command's answer", async () => {
    const { relay } = await createDesktopSession(earlyAnswer(true));
    const frames: unknown[] = [];
    await relay.stream({ workspaceId: "ws_acme", message: "hi" }, (f) => frames.push(f));
    expect(frames.map((f) => (f as { event: string }).event)).toEqual(["chat.started", "message.completed"]);
  });

  it("settles anyway once the end marker is overdue", async () => {
    vi.useFakeTimers();
    try {
      const { relay } = await createDesktopSession(earlyAnswer(false));
      let settled = false;
      const done = relay
        .stream({ workspaceId: "ws_acme", message: "hi" }, () => {})
        .then(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(STREAM_END_GRACE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers no frame that arrives after the marker was overdue", async () => {
    vi.useFakeTimers();
    try {
      let channel: { send: (value: unknown) => void } | null = null;
      const bridge: HostBridge = {
        async invoke<T>(command: string, args?: Record<string, unknown>) {
          if (command === "auth_session") return signedIn(1) as T;
          channel = channelArg<unknown>(args, "onEvent");
          return undefined as T;
        },
        listen: async () => () => {},
        invokeBytes: () => Promise.reject(new Error("unexpected upload")),
        channel: <T>(onMessage: (value: T) => void) => ({ send: onMessage }),
      };
      const { relay } = await createDesktopSession(bridge);
      const frames: unknown[] = [];
      const done = relay.stream({ workspaceId: "ws_acme", message: "hi" }, (f) => frames.push(f));
      await vi.advanceTimersByTimeAsync(STREAM_END_GRACE_MS);
      await done;
      (channel as { send: (value: unknown) => void } | null)?.send({ event: "chat.started", data: { run_id: "r1" } });
      expect(frames).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["after it started", true],
    ["before it started", false],
  ])("emits nothing of a turn that settled %s when a frame still comes", async (_name, startFirst) => {
    type Frame = { event: string; data: unknown };
    let late: (frame: Frame) => void = () => {};
    const relay = {
      stream: async (_request: unknown, onFrame: (frame: Frame) => void) => {
        if (startFirst) onFrame({ event: "chat.started", data: { run_id: "r1" } });
        late = onFrame;
      },
    } as unknown as ClientRelay;
    const session = {
      status: "signed-in" as const,
      account: { ...LAN, server: "self-hosted" as const, workspace: { id: "ws_acme", name: "Acme" } },
    };
    const chat = createDesktopChat(
      relay,
      () => session,
      async () => {},
      () => "en",
      { usable: () => "ws_acme", refresh: async () => {} },
    );
    const seen: { type?: string }[] = [];
    chat.onAgent((p) => seen.push(p as { type?: string }));
    const sent = chat.request("chat.send", { agentId: "lan-bot", sessionKey: "s1", message: "hi" }, {});
    if (startFirst) await expect(sent).resolves.toEqual({ runId: "r1", sessionKey: "s1" });
    else expect(clientReasonOf(await sent.catch((e: unknown) => e))).toBe("closed-early");
    await new Promise((r) => setTimeout(r, 0));
    const settled = seen.map((e) => e.type);
    expect(settled).toEqual(startFirst ? ["run.started", "run.failed"] : []);
    late({ event: "chat.started", data: { run_id: "r2" } });
    late({ event: "message.completed", data: { message: { content: "late" } } });
    expect(seen.map((e) => e.type)).toEqual(settled);
  });

  it("never hands the end marker to the turn", async () => {
    const { relay } = await createDesktopSession(earlyAnswer(true));
    const frames: unknown[] = [];
    await relay.stream({ workspaceId: "ws_acme", message: "hi" }, (f) => frames.push(f));
    expect(frames).not.toContainEqual(expect.objectContaining({ event: STREAM_END }));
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

describe("a signed-in call refused by the server's certificate pin", () => {
  const REFUSED = {
    code: "UNAVAILABLE",
    message: "Nothing was sent.",
    details: { relay_code: "certificate_changed", certificate_changed: true },
  };

  it("is not an unanswered server, and raises the warning until a later request is answered", async () => {
    let refuse = true;
    const host = fakeHost({
      auth_session: () => signedIn(1, LAN_WS),
      client_agents: () => (refuse ? Promise.reject(REFUSED) : {}),
    });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    const seen: (string | null)[] = [];
    certificateRefusal.subscribe(() => seen.push(certificateRefusal.get()?.origin ?? null));

    const failed = await relay.agents("ws_acme").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RpcError);
    expect(isNoAnswer(failed)).toBe(false);
    expect(certificateRefusal.get()).toEqual({ origin: LAN.origin, problem: "changed" });

    refuse = false;
    await relay.agents("ws_acme");
    expect(seen).toEqual([LAN.origin, null]);
  });

  it("stays when a request sent before the refusal is answered after it", async () => {
    let answer = (_: unknown) => {};
    const host = fakeHost({
      auth_session: () => signedIn(1, LAN_WS),
      client_workspaces: () => new Promise((resolve) => (answer = resolve)),
      client_agents: reject(REFUSED),
    });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    const earlier = relay.workspaces();
    await expect(relay.agents("ws_acme")).rejects.toThrow();
    answer({});
    await earlier;
    expect(certificateRefusal.get()?.origin).toBe(LAN.origin);
  });

  it("is not raised by an unanswered server, and leaves with the account", async () => {
    let error: unknown = { code: "UNAVAILABLE", message: "x", details: { relay_code: "no_answer" } };
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), client_agents: () => Promise.reject(error) });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    await expect(relay.agents("ws_acme")).rejects.toBeInstanceOf(NoAnswerError);
    expect(certificateRefusal.get()).toBeNull();
    error = REFUSED;
    await expect(relay.agents("ws_acme")).rejects.toThrow();
    host.emit(signedOut(2));
    expect(certificateRefusal.get()).toBeNull();
  });

  const UNTRUSTED = { code: "UNAVAILABLE", message: "x", details: { relay_code: "certificate_untrusted", certificate_untrusted: true } };
  const ANSWERED = { code: "NOT_FOUND", message: "x", details: { relay_code: "not_found", status: 404 } };
  const deferred = () => {
    let settle = { resolve: (_: unknown) => {}, reject: (_: unknown) => {} };
    const promise = new Promise((resolve, reject) => (settle = { resolve, reject }));
    return { promise, ...settle };
  };

  it("says a certificate this computer does not trust is that, not a changed one", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), client_agents: reject(UNTRUSTED) });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    expect(isNoAnswer(await relay.agents("ws_acme").catch((e: unknown) => e))).toBe(false);
    expect(certificateRefusal.get()).toEqual({ origin: LAN.origin, problem: "untrusted" });
  });

  it("comes down when the server itself answers a later request with an error", async () => {
    let error: unknown = REFUSED;
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), client_agents: () => Promise.reject(error) });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    await expect(relay.agents("ws_acme")).rejects.toThrow();
    // A failure that never reached the server says nothing about the certificate.
    error = { code: "UNAVAILABLE", message: "x", details: { relay_code: "no_answer" } };
    await expect(relay.agents("ws_acme")).rejects.toThrow();
    expect(certificateRefusal.get()).not.toBeNull();
    error = ANSWERED;
    await expect(relay.agents("ws_acme")).rejects.toThrow();
    expect(certificateRefusal.get()).toBeNull();
  });

  it("ignores a refusal that arrives after the account changed, or after the pin was removed", async () => {
    let late = deferred();
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), client_agents: () => late.promise });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);

    const sentBefore = relay.agents("ws_acme");
    host.emit(signedIn(2, { ...LAN_WS, id: "other", origin: "https://other.example" }));
    // Back again: the same account, but the request belongs to the earlier time.
    host.emit(signedIn(3, LAN_WS));
    late.reject(REFUSED);
    await expect(sentBefore).rejects.toThrow();
    expect(certificateRefusal.get()).toBeNull();

    late = deferred();
    const underOldPin = relay.agents("ws_acme");
    certificateRefusal.forget(LAN.origin);
    late.reject(REFUSED);
    await expect(underOldPin).rejects.toThrow();
    expect(certificateRefusal.get()).toBeNull();
  });

  it("is raised by a new account's first request, made before it has a workspace", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), client_workspaces: reject(REFUSED) });
    const { certificateRefusal } = await createDesktopSession(host.bridge);
    // No workspace yet, so reading the list is the first thing the app does for this account.
    host.emit(signedIn(2, { ...LAN, id: "other", origin: "https://other.example" }));
    await vi.waitFor(() => expect(certificateRefusal.get()?.origin).toBe("https://other.example"));
  });

  it("is raised by a new account's first request when the previous one had its list loaded", async () => {
    let refuse = false;
    const host = fakeHost({
      auth_session: () => signedIn(1, LAN_WS),
      client_workspaces: () => (refuse ? Promise.reject(REFUSED) : { workspaces: [] }),
    });
    const { adapter, certificateRefusal } = await createDesktopSession(host.bridge);
    await adapter.workspaceList?.recheck(new AbortController().signal);
    expect(adapter.workspaceList?.get()).not.toBeNull();
    refuse = true;
    // Dropping the previous list is what starts the new account's read.
    host.emit(signedIn(2, { ...LAN, id: "other", origin: "https://other.example" }));
    await vi.waitFor(() => expect(certificateRefusal.get()?.origin).toBe("https://other.example"));
  });

  it("asks the server again on recheck only while it stands", async () => {
    const host = fakeHost({
      auth_session: () => signedIn(1, LAN_WS),
      client_agents: reject(REFUSED),
      client_workspaces: () => ({ workspaces: [] }),
    });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    const asked = () => host.calls.filter((c) => c.command === "client_workspaces").length;
    certificateRefusal.recheck();
    expect(asked()).toBe(0);
    await expect(relay.agents("ws_acme")).rejects.toThrow();
    certificateRefusal.recheck();
    await vi.waitFor(() => expect(certificateRefusal.get()).toBeNull());
    expect(asked()).toBe(1);
  });

  it.each([
    [
      "an upload",
      "client_upload",
      (relay: ClientRelay) => relay.upload({ workspaceId: "ws_acme", fileName: "a.txt", bytes: new Uint8Array(1) }),
    ],
    ["a chat turn", "client_stream", (relay: ClientRelay) => relay.stream({ workspaceId: "ws_acme", message: "hi" }, () => {})],
  ])("is raised by %s", async (_name, command, send) => {
    const host = fakeHost({ auth_session: () => signedIn(1, LAN_WS), [command]: reject(REFUSED) });
    const { relay, certificateRefusal } = await createDesktopSession(host.bridge);
    await expect(send(relay)).rejects.toThrow();
    expect(certificateRefusal.get()?.origin).toBe(LAN.origin);
  });
});
