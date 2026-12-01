import { SignInFailure } from "@dewee/app-core";
import { classifyError, RpcError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { createDesktopSession, type HostBridge, SESSION_EVENT } from "./desktop-session";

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
        generation = 1;
        return LAN;
      },
    });
    const { adapter } = await createDesktopSession(host.bridge);
    const onWaiting = vi.fn();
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
    const account = await adapter.begin(server, { signal: new AbortController().signal, onWaiting });
    expect(account).toEqual(LAN);
    expect(onWaiting).toHaveBeenCalledWith(1234);
    expect(adapter.getSession()).toEqual({ status: "signed-in", account: LAN });
    expect(host.calls.find((c) => c.command === "auth_begin")?.args).toMatchObject({ origin: server.origin, kind: "self-hosted" });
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

  it("keeps Gateway requests unavailable while signed in", async () => {
    const host = fakeHost({ auth_session: () => signedIn(1) });
    const { transport, capabilities } = await createDesktopSession(host.bridge);
    const error = await transport.request("agents.list").catch((e: unknown) => e);
    expect(classifyError(error).kind).toBe("unsupported");
    expect(capabilities.get("chat")).toBe("gated");
  });
});
