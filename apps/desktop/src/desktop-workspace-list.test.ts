import { relayCodeOf } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { createDesktopSession, type HostBridge, SESSION_EVENT } from "./desktop-session";

const LAN = {
  id: "dewee.acme.example|user_lan",
  user: { id: "user_lan", name: "Lan" },
  workspace: null as { id: string; name: string } | null,
  server: "self-hosted",
  where: "dewee.acme.example",
  origin: "https://dewee.acme.example",
};
const MINH = { ...LAN, id: "dewee.acme.example|user_minh", user: { id: "user_minh", name: "Minh" } };
type Account = typeof LAN;
const ws = (id: string, status: string) => ({ id, name: `Name ${id}`, role: "owner", status });
const signal = () => new AbortController().signal;

/** What a desktop host keeps: it outlives the page, and the page's session is only what it reports. */
function createHost(workspaces: unknown[], account: Account | null = LAN) {
  const host = {
    workspaces,
    account,
    generation: 1,
    fail: false,
    /** Answers held until the test releases them, by command. */
    hold: {} as Record<string, Promise<void> | undefined>,
    calls: [] as { command: string; args?: Record<string, unknown> }[],
    emit: (_payload: unknown): void => {},
    snapshot: () => ({
      generation: host.generation,
      session: host.account ? { status: "signed-in", account: host.account } : { status: "signed-out" },
    }),
    /** A session change of the host's own: a sign-in, a switch, a sign-out. */
    become(next: Account | null) {
      host.account = next;
      host.generation += 1;
      host.emit(host.snapshot());
    },
  };
  const isOpen = (id: unknown) => (host.workspaces as { id: string; status: string }[]).find((w) => w.id === id && w.status === "active");
  const bridge: HostBridge = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      host.calls.push({ command, args });
      const list = host.workspaces;
      const before = host.generation;
      await host.hold[command];
      switch (command) {
        case "auth_session":
          return host.snapshot() as T;
        case "auth_begin":
          host.become(host.account);
          return host.account as T;
        case "client_capabilities":
          return { features: { chat: { state: "on" } } } as T;
        case "client_agents":
          return { agents: [] } as T;
        case "client_abort":
        case "client_cancel":
          return null as T;
        case "client_workspaces":
          if (host.fail) throw { code: "UNAVAILABLE", message: "x", details: { relay_code: "no_answer" } };
          return { workspaces: list } as T;
        case "auth_open_workspace": {
          // The rules of the Rust command (`SessionManager::open_workspace`).
          if (host.generation !== before || !host.account) throw { code: "ACCOUNT_CHANGED", message: "x" };
          const target = isOpen(args?.workspaceId);
          if (!target) throw { code: "NOT_FOUND", message: "x", details: { relay_code: "workspace_not_open" } };
          const current = host.account.workspace;
          if (current?.id === target.id) return null as T;
          if (isOpen(current?.id)) throw { code: "FAILED_PRECONDITION", message: "x", details: { relay_code: "workspace_in_use" } };
          host.become({ ...host.account, workspace: { id: target.id, name: `Name ${target.id}` } });
          return null as T;
        }
        default:
          throw new Error(`unexpected command ${command}`);
      }
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(SESSION_EVENT);
      host.emit = (payload) => handler(payload as T);
      return () => {};
    },
    channel: () => ({}),
    invokeBytes: () => Promise.reject(new Error("no uploads")),
  };
  return Object.assign(host, { bridge });
}

/** Holds a command's answers; the returned function lets them go. */
function hold(host: ReturnType<typeof createHost>, command: string) {
  let release = () => {};
  host.hold[command] = new Promise((resolve) => {
    release = () => {
      host.hold[command] = undefined;
      resolve();
    };
  });
  return () => release();
}

/** The page over `host`; calling it again is the app started again on the same device. */
async function start(host: ReturnType<typeof createHost>) {
  const session = await createDesktopSession(host.bridge);
  const list = session.adapter.workspaceList;
  if (!list) throw new Error("no workspace list");
  const workspace = () => {
    const now = session.adapter.getSession();
    return now.status === "signed-in" ? now.account.workspace : undefined;
  };
  return { ...session, list, workspace };
}
const boot = async (workspaces: unknown[], account: Account | null = LAN) => {
  const host = createHost(workspaces, account);
  return { host, ...(await start(host)) };
};

/** Every workspace a request named, in order. */
const asked = (host: ReturnType<typeof createHost>) =>
  host.calls
    .filter((c) => c.command !== "auth_open_workspace")
    .flatMap((c) => (c.args && "workspaceId" in c.args ? [c.args.workspaceId] : []));
const count = (host: ReturnType<typeof createHost>, command: string) => host.calls.filter((c) => c.command === command).length;

describe("workspace list of the desktop sign-in", () => {
  it("names workspaces that cannot be opened, and never opens or asks one for data", async () => {
    const { host, capabilities, list, workspace } = await boot([ws("ws_s", "not_ready"), ws("ws_o", "suspended")]);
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
    expect(asked(host)).toEqual([]);
    expect(count(host, "auth_open_workspace")).toBe(0);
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

  it("opens a workspace that became ready, and the same one after a relaunch", async () => {
    const { host, adapter, capabilities, list, workspace } = await boot([ws("ws_new", "not_ready"), ws("ws_old", "suspended")]);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    const heard = vi.fn(() => list.get()?.open.map((w) => w.id));
    adapter.subscribe(heard);
    const seen: unknown[] = [];
    list.subscribe(() => seen.push([list.get()?.open.map((w) => w.id), workspace()?.id]));
    host.workspaces = [ws("ws_new", "active"), ws("ws_old", "suspended")];
    await list.recheck(signal());
    expect(workspace()).toEqual({ id: "ws_new", name: "Name ws_new" });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard).toHaveReturnedWith(["ws_new"]);
    // The list never says a workspace can be opened before one is.
    expect(seen).toEqual([[["ws_new"], "ws_new"]]);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));

    // An older workspace is open again, and first in the server's list.
    host.workspaces = [ws("ws_old", "active"), ws("ws_new", "active")];
    host.calls.length = 0;
    const again = await start(host);
    expect(again.workspace()?.id).toBe("ws_new");
    await vi.waitFor(() => expect(again.capabilities.get("chat")).toBe("live"));
    await again.transport.request("agents.list");
    await again.list.recheck(signal());
    expect(again.workspace()?.id).toBe("ws_new");
    expect(new Set(asked(host))).toEqual(new Set(["ws_new"]));
  });

  it("opens one for a restored account without any before a request goes out, and shows that one", async () => {
    const { host, adapter, capabilities, transport, list, workspace } = await boot([
      ws("bad/id", "active"),
      ws("ws_a", "active"),
      ws("ws_b", "active"),
    ]);
    const [agents] = await Promise.all([transport.request("agents.list"), list.recheck(signal())]);
    expect(agents).toBeTruthy();
    expect(workspace()?.id).toBe("ws_a");
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    // One read of the list told the notice, the capability map and the request.
    expect(count(host, "client_workspaces")).toBe(1);
    expect(count(host, "auth_open_workspace")).toBe(1);
    expect(new Set(asked(host))).toEqual(new Set(["ws_a"]));
    const session = adapter.getSession();
    host.workspaces = [ws("ws_new", "active"), ws("ws_a", "active")];
    await list.recheck(signal());
    expect(adapter.getSession()).toBe(session);
  });

  it("sends nothing to a workspace the host refused to open", async () => {
    const { host, capabilities, transport, list, workspace } = await boot([ws("ws_s", "not_ready")]);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    host.workspaces = [ws("ws_s", "active")];
    const release = hold(host, "auth_open_workspace");
    const request = transport.request("agents.list").catch((e: unknown) => relayCodeOf(e));
    await vi.waitFor(() => expect(count(host, "auth_open_workspace")).toBe(1));
    // Suspended between the page's read and the host's own.
    host.workspaces = [ws("ws_s", "suspended")];
    release();
    // The page's own words for it, not the host's refusal.
    expect(await request).toBe("no_workspace");
    expect(workspace()).toBeNull();
    expect(asked(host)).toEqual([]);
    await list.recheck(signal());
    expect(list.get()?.waiting).toHaveLength(1);
  });

  it("asks a suspended workspace for nothing, and lets another one open", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, capabilities, transport, list, workspace } = await boot([ws("ws_1", "suspended"), ws("ws_2", "not_ready")], own);
    // Until the list was read nobody knows; the server refuses on its own.
    await vi.waitFor(() => expect(asked(host)).toEqual(["ws_1"]));
    await list.recheck(signal());
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    host.calls.length = 0;
    await expect(transport.request("agents.list")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(asked(host)).toEqual([]);
    expect(workspace()?.id).toBe("ws_1");

    host.workspaces = [ws("ws_1", "suspended"), ws("ws_2", "active")];
    // A stop meant for a conversation of the suspended one never goes to the other.
    await expect(transport.request("chat.abort", { sessionKey: "s1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(count(host, "client_abort")).toBe(0);
    expect(workspace()?.id).toBe("ws_2");
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(new Set(asked(host))).toEqual(new Set(["ws_2"]));
  });

  it("uses a suspended workspace again once it is active", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, adapter, capabilities, list } = await boot([ws("ws_1", "suspended")], own);
    await list.recheck(signal());
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    const session = adapter.getSession();
    host.workspaces = [ws("ws_1", "active")];
    await list.recheck(signal());
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    expect(adapter.getSession()).toBe(session);
  });

  it("shows no workspace after a new sign-in of the same account when the host names none", async () => {
    const { host, adapter, list, workspace } = await boot([ws("ws_s", "active")]);
    await list.recheck(signal());
    expect(workspace()?.id).toBe("ws_s");
    host.workspaces = [ws("ws_s", "suspended")];
    host.calls.length = 0;
    host.become({ ...LAN, workspace: null });
    expect(workspace()).toBeNull();
    await adapter.begin(
      {
        origin: LAN.origin,
        host: LAN.where,
        kind: "self-hosted",
        version: "",
        requiredVersion: "",
        compatible: true,
        signInMethod: "",
        privateCa: false,
      },
      { signal: signal(), onWaiting: () => {} },
    );
    await list.recheck(signal());
    expect(workspace()).toBeNull();
    expect(asked(host)).toEqual([]);
  });

  it("never replaces a workspace in use that the list leaves out", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, list, workspace } = await boot([ws("ws_s", "not_ready"), ws("ws_1", "active")], own);
    expect(list.get()).toBeNull();
    await list.recheck(signal());
    expect(list.get()?.waiting).toHaveLength(1);
    // Left out for a status this app does not know, for one.
    host.workspaces = [ws("ws_s", "active"), ws("ws_1", "setting_up")];
    await list.recheck(signal());
    expect(workspace()?.id).toBe("ws_1");
    expect(count(host, "auth_open_workspace")).toBe(0);
  });

  it("rejects an unreadable list and keeps what it knew", async () => {
    const { host, list } = await boot([ws("ws_s", "not_ready")]);
    await vi.waitFor(() => expect(list.get()).not.toBeNull());
    const known = list.get();
    host.fail = true;
    await expect(list.recheck(signal())).rejects.toThrow();
    expect(list.get()).toBe(known);
  });

  it("has the capability map follow a list that can be read again", async () => {
    const host = createHost([ws("ws_s", "not_ready")]);
    host.fail = true;
    const { capabilities, list } = await start(host);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("unreachable"));
    host.fail = false;
    const before = count(host, "client_workspaces");
    await list.recheck(signal());
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    expect(list.get()?.waiting).toHaveLength(1);
    expect(count(host, "client_workspaces")).toBe(before + 1);
  });

  it("stops the read only when nobody waits for it any more", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, list } = await boot([ws("ws_1", "active"), ws("ws_s", "not_ready")], own);
    const release = hold(host, "client_workspaces");
    const [one, two] = [new AbortController(), new AbortController()];
    const first = list.recheck(one.signal);
    const second = list.recheck(two.signal);
    expect(count(host, "client_workspaces")).toBe(1);
    one.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(count(host, "client_cancel")).toBe(0);
    two.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(count(host, "client_cancel")).toBe(1);
    // A later check does not join the read given up.
    const third = list.recheck(signal());
    expect(count(host, "client_workspaces")).toBe(2);
    release();
    await third;
    expect(list.get()?.waiting).toHaveLength(1);
  });

  it("drops a list that arrives after the session changed", async () => {
    for (const next of [
      { ...MINH, workspace: { id: "ws_m", name: "M" } },
      { ...LAN, workspace: { id: "ws_9", name: "Nine" } },
    ]) {
      const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
      const { host, list } = await boot([ws("ws_1", "active"), ws("ws_s", "not_ready")], own);
      const heard = vi.fn();
      list.subscribe(heard);
      const release = hold(host, "client_workspaces");
      const late = list.recheck(signal()).catch(() => undefined);
      host.become(next);
      release();
      await late;
      expect(list.get()).toBeNull();
      expect(heard).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["a sign-out", null],
    ["a switch", MINH],
  ] as const)("opens nothing for %s that overtook the command", async (_name, next) => {
    const { host, capabilities, list, workspace } = await boot([ws("ws_s", "not_ready")]);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    host.workspaces = [ws("ws_s", "active")];
    const release = hold(host, "auth_open_workspace");
    const late = list.recheck(signal()).catch(() => undefined);
    await vi.waitFor(() => expect(count(host, "auth_open_workspace")).toBe(1));
    host.workspaces = [];
    host.become(next);
    expect(list.get()).toBeNull();
    release();
    await late;
    expect(workspace()).toBe(next ? null : undefined);
    expect(asked(host)).toEqual([]);
    // Only what the account in use now read itself, if any.
    await vi.waitFor(() => expect(list.get()).toEqual(next ? { open: [], waiting: [], empty: true } : null));
  });

  it("forgets the list at once when another account takes over, and with a sign-out", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, list } = await boot([ws("ws_1", "active"), ws("ws_s", "not_ready")], own);
    await list.recheck(signal());
    expect(list.get()?.waiting).toHaveLength(1);
    // Its workspace is known, so nothing reads the list for this account yet.
    host.become({ ...MINH, workspace: { id: "ws_1", name: "One" } });
    expect(list.get()).toBeNull();
    await list.recheck(signal());
    expect(list.get()).not.toBeNull();
    host.become(null);
    expect(list.get()).toBeNull();
    const before = host.calls.length;
    await list.recheck(signal());
    expect(host.calls).toHaveLength(before);
  });
});
