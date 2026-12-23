import { describe, expect, it, vi } from "vitest";
import { createDesktopSession, type HostBridge } from "./desktop-session";

const LAN = {
  id: "dewee.acme.example|user_lan",
  user: { id: "user_lan", name: "Lan" },
  workspace: null as { id: string; name: string } | null,
  server: "self-hosted",
  where: "dewee.acme.example",
  origin: "https://dewee.acme.example",
};
const signedIn = (generation: number, account: object = LAN) => ({ generation, session: { status: "signed-in", account } });
const ws = (id: string, status: string) => ({ id, name: `Name ${id}`, role: "owner", status });
const signal = () => new AbortController().signal;

/** A desktop session over a host whose workspace list a test changes as it goes. */
async function boot(first: unknown[], account: object = LAN) {
  const server = { workspaces: first, fail: false };
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  let emit: (payload: unknown) => void = () => {};
  const bridge: HostBridge = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      if (command === "auth_session") return signedIn(1, account) as T;
      if (command === "client_capabilities") return { features: { chat: { state: "on" } } } as T;
      if (command === "client_agents") return { agents: [] } as T;
      if (command === "client_workspaces") {
        if (server.fail) throw { code: "UNAVAILABLE", message: "x", details: { relay_code: "no_answer" } };
        return { workspaces: server.workspaces } as T;
      }
      throw new Error(`unexpected command ${command}`);
    },
    async listen<T>(_event: string, handler: (payload: T) => void) {
      emit = (payload) => handler(payload as T);
      return () => {};
    },
    channel: () => ({}),
    invokeBytes: () => Promise.reject(new Error("no uploads")),
  };
  const session = await createDesktopSession(bridge);
  const list = session.adapter.workspaceList;
  if (!list) throw new Error("no workspace list");
  const workspace = () => {
    const now = session.adapter.getSession();
    return now.status === "signed-in" ? now.account.workspace : undefined;
  };
  return { ...session, server, calls, list, workspace, emit: (payload: unknown) => emit(payload) };
}

describe("workspace list of the desktop sign-in", () => {
  it("names workspaces that cannot be opened, and never opens or asks one for data", async () => {
    const { capabilities, calls, list, workspace } = await boot([ws("ws_s", "not_ready"), ws("ws_o", "suspended")]);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    expect(list.get()).toEqual({
      open: [],
      waiting: [
        { id: "ws_s", name: "Name ws_s", status: "not_ready" },
        { id: "ws_o", name: "Name ws_o", status: "suspended" },
      ],
      empty: false,
    });
    await list.recheck(signal());
    expect(workspace()).toBeNull();
    expect(calls.some((c) => c.args && "workspaceId" in c.args)).toBe(false);
  });

  it("tells a person in no workspace from one whose status it does not know", async () => {
    for (const [first, empty] of [
      [[], true],
      [[ws("ws_s", "setting_up")], false],
    ] as const) {
      const { list } = await boot([...first]);
      await vi.waitFor(() => expect(list.get()).toEqual({ open: [], waiting: [], empty }));
    }
  });

  it("opens a workspace that became ready, and keeps it while the host still reports none", async () => {
    const { adapter, transport, capabilities, server, calls, list, workspace, emit } = await boot([ws("ws_s", "not_ready")]);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    const heard = vi.fn();
    adapter.subscribe(heard);
    server.workspaces = [ws("ws_s", "active")];
    await list.recheck(signal());
    expect(heard).toHaveBeenCalledTimes(1);
    expect(workspace()).toEqual({ id: "ws_s", name: "Name ws_s" });
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    await transport.request("agents.list");
    expect(calls.at(-1)).toMatchObject({ command: "client_agents", args: { workspaceId: "ws_s" } });
    // The host publishes the same account again: nothing changes.
    emit(signedIn(2));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(workspace()?.id).toBe("ws_s");
    // A workspace the host names itself wins.
    emit(signedIn(3, { ...LAN, workspace: { id: "ws_host", name: "Host" } }));
    expect(workspace()?.id).toBe("ws_host");
  });

  it("does not restart the screens for a workspace the requests already use", async () => {
    const { adapter, capabilities, server, list } = await boot([ws("ws_s", "not_ready"), ws("ws_1", "active")]);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    const session = adapter.getSession();
    server.workspaces = [ws("ws_s", "active"), ws("ws_1", "active")];
    await list.recheck(signal());
    expect(adapter.getSession()).toBe(session);
    expect(list.get()?.open).toHaveLength(2);
  });

  it("never replaces the workspace the host opened", async () => {
    const { server, list, workspace } = await boot([ws("ws_s", "not_ready"), ws("ws_1", "active")], {
      ...LAN,
      workspace: { id: "ws_1", name: "One" },
    });
    expect(list.get()).toBeNull();
    await list.recheck(signal());
    expect(list.get()?.waiting).toHaveLength(1);
    server.workspaces = [ws("ws_s", "active")];
    await list.recheck(signal());
    expect(workspace()?.id).toBe("ws_1");
  });

  it("rejects an unreadable list and keeps what it knew", async () => {
    const { server, list } = await boot([ws("ws_s", "not_ready")]);
    await vi.waitFor(() => expect(list.get()).not.toBeNull());
    const known = list.get();
    server.fail = true;
    await expect(list.recheck(signal())).rejects.toThrow();
    expect(list.get()).toBe(known);
  });

  it("forgets the list and the opened workspace with the account", async () => {
    const { server, calls, list, workspace, emit } = await boot([ws("ws_s", "not_ready")]);
    await vi.waitFor(() => expect(list.get()).not.toBeNull());
    server.workspaces = [ws("ws_s", "active")];
    await list.recheck(signal());
    expect(workspace()?.id).toBe("ws_s");
    server.workspaces = [];
    emit(signedIn(2, { ...LAN, id: "other" }));
    expect(workspace()).toBeNull();
    // What is known now came from the other account's own read.
    await vi.waitFor(() => expect(list.get()).toEqual({ open: [], waiting: [], empty: true }));
    emit({ generation: 3, session: { status: "signed-out" } });
    expect(list.get()).toBeNull();
    const before = calls.length;
    await list.recheck(signal());
    expect(calls).toHaveLength(before);
    emit(signedIn(4));
    expect(workspace()).toBeNull();
  });
});
