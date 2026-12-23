import { WorkspaceSwitchIncomplete } from "@dewee/app-core";
import { describe, expect, it, vi } from "vitest";
import { probeBff } from "./bff-runtime";

const SESSION = {
  signIn: "available",
  issuer: "https://issuer.example",
  session: { user: { id: "u_1", email: "an@example.com", displayName: "An" }, expiresAt: "2026-12-31T00:00:00.000Z" },
  csrfToken: "c".repeat(43),
};
const ws = (id: string, status: string) => ({ id, name: `Name ${id}`, role: "owner", status });
const signal = () => new AbortController().signal;

/** The BFF parts over a server whose workspace list a test changes as it goes. */
async function boot(first: unknown) {
  const server = { workspaces: first, fail: false, late: null as { workspaces?: unknown } | null, hold: null as Promise<void> | null };
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const path = String(input);
    asked.push(path);
    if (path === "/bff/session") return Response.json(SESSION);
    if (path === "/bff/auth/logout") return Response.json({ ok: true });
    if (path.startsWith("/bff/api/workspaces") && !path.includes("/ws_")) {
      const answered = server.workspaces;
      await server.hold;
      const answer = server.late ? server.late.workspaces : answered;
      return server.fail ? Response.json({ error: { code: "x", message: "x" } }, { status: 503 }) : Response.json({ workspaces: answer });
    }
    if (path.endsWith("/capabilities")) return Response.json({ features: { chat: { state: "on" } } });
    return Response.json({ agents: [] });
  };
  const nav = { assign: vi.fn<(url: string) => void>(), returnPath: () => "/", reload: vi.fn<() => void>() };
  const probe = await probeBff({ fetch, nav, timeoutMs: 2_500 });
  if (probe.status !== "ready") throw new Error(probe.status);
  const { adapter, parts } = probe.bff;
  return { adapter, parts, server, asked, list: adapter.workspaceList };
}

describe("workspace list of the web sign-in", () => {
  it("names workspaces that cannot be opened, and never opens, lists or asks one for data", async () => {
    const { adapter, parts, asked, list } = await boot([ws("ws_s", "not_ready"), ws("ws_o", "suspended")]);
    expect(list.get()).toEqual({
      open: [],
      waiting: [
        { id: "ws_s", name: "Name ws_s", status: "not_ready" },
        { id: "ws_o", name: "Name ws_o", status: "suspended" },
      ],
      empty: false,
    });
    expect(adapter.workspaceId()).toBeNull();
    expect(adapter.listWorkspaces()).toEqual([]);
    await vi.waitFor(() => expect(parts.capabilities.reason?.("chat")).toBe("no-workspace"));
    await expect(adapter.switchWorkspace("ws_s")).rejects.toThrow();
    await list.recheck(signal());
    expect(adapter.workspaceId()).toBeNull();
    expect(asked.filter((p) => p.includes("/ws_"))).toEqual([]);
  });

  it("opens the ready one of a mixed list as before", async () => {
    const { adapter, list } = await boot([ws("ws_s", "not_ready"), ws("ws_1", "active")]);
    expect(adapter.workspaceId()).toBe("ws_1");
    expect(adapter.listWorkspaces()).toEqual([{ id: "ws_1", name: "Name ws_1" }]);
    expect(list.get()?.waiting).toHaveLength(1);
  });

  it("tells a person in no workspace from one whose status it does not know", async () => {
    expect((await boot([])).list.get()).toEqual({ open: [], waiting: [], empty: true });
    expect((await boot([ws("ws_s", "setting_up")])).list.get()).toEqual({ open: [], waiting: [], empty: false });
  });

  it("opens a workspace that became ready when none is open, reading past the BFF's cache", async () => {
    const { adapter, parts, server, asked, list } = await boot([ws("ws_s", "not_ready")]);
    const same = list.get();
    await list.recheck(signal());
    // Nothing changed: the same object, so nobody renders again.
    expect(list.get()).toBe(same);
    server.workspaces = [ws("ws_s", "active")];
    await list.recheck(signal());
    expect(adapter.workspaceId()).toBe("ws_s");
    expect(asked.filter((p) => p === "/bff/api/workspaces?fresh=1")).toHaveLength(3);
    await vi.waitFor(() => expect(parts.capabilities.get("chat")).toBe("live"));
  });

  it("lists a workspace that became ready without leaving the one in use", async () => {
    const { adapter, server, list } = await boot([ws("ws_s", "not_ready"), ws("ws_1", "active")]);
    const session = adapter.getSession();
    server.workspaces = [ws("ws_s", "active"), ws("ws_1", "active")];
    await list.recheck(signal());
    expect(adapter.getSession()).toBe(session);
    expect(adapter.listWorkspaces().map((w) => w.id)).toEqual(["ws_s", "ws_1"]);
    // Not even when the one in use is missing from the answer.
    server.workspaces = [ws("ws_s", "active")];
    await list.recheck(signal());
    expect(adapter.getSession()).toBe(session);
  });

  it("drops an answer that a switch overtook", async () => {
    const { adapter, server, list } = await boot([ws("ws_2", "not_ready"), ws("ws_1", "active")]);
    let release = () => {};
    server.hold = new Promise((resolve) => {
      release = resolve;
    });
    const late = list.recheck(signal());
    server.workspaces = [ws("ws_2", "active"), ws("ws_1", "active")];
    const switched = adapter.switchWorkspace("ws_2");
    release();
    await Promise.all([late, switched]);
    expect(adapter.workspaceId()).toBe("ws_2");
    expect(list.get()?.waiting).toEqual([]);
  });

  it("rejects an unreadable list and keeps what it knew", async () => {
    for (const first of [[ws("ws_s", "not_ready")], [ws("ws_s", "not_ready"), ws("ws_1", "active")]]) {
      const { server, list } = await boot(first);
      const known = list.get();
      server.fail = true;
      await expect(list.recheck(signal())).rejects.toThrow();
      expect(list.get()).toBe(known);
    }
  });

  it("forgets the list on sign-out, and asks nothing afterwards", async () => {
    const { adapter, asked, list } = await boot([ws("ws_s", "not_ready")]);
    const heard = vi.fn();
    list.subscribe(heard);
    await adapter.signOut("u_1", signal());
    expect(list.get()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    const before = asked.length;
    await list.recheck(signal());
    expect(asked).toHaveLength(before);
  });

  it("drops an answer that arrives after the session ended", async () => {
    const { adapter, server, list } = await boot([ws("ws_1", "active"), ws("ws_s", "not_ready")]);
    let release = () => {};
    server.hold = new Promise((resolve) => {
      release = resolve;
    });
    const late = list.recheck(signal());
    await adapter.signOut("u_1", signal());
    expect(list.get()).toBeNull();
    const heard = vi.fn();
    list.subscribe(heard);
    adapter.onWorkspacesChanged(heard);
    release();
    await late;
    expect(list.get()).toBeNull();
    expect(adapter.listWorkspaces()).toEqual([]);
    expect(heard).not.toHaveBeenCalled();
  });

  it("drops an older answer that arrives after a refused switch read the list again", async () => {
    const { adapter, server, list } = await boot([ws("ws_1", "active"), ws("ws_s", "not_ready")]);
    let release = () => {};
    server.hold = new Promise((resolve) => {
      release = resolve;
    });
    const late = list.recheck(signal());
    server.hold = null;
    server.workspaces = [ws("ws_1", "active"), ws("ws_s", "suspended")];
    await expect(adapter.switchWorkspace("ws_s")).rejects.toThrow();
    const known = list.get();
    expect(known?.waiting[0]?.status).toBe("suspended");
    release();
    await late;
    expect(list.get()).toBe(known);
  });
});

describe.each([
  ["without a list", undefined],
  ["with a broken entry", [{ id: "ws_1", name: "Acme" }, ws("ws_2", "active")]],
  ["with nothing but a broken entry", [null]],
])("a workspace answer %s", (_name, broken) => {
  const unreadable = { clientReason: "unexpected-answer" };

  it("is not a sign-in without a workspace: the next request reads it again", async () => {
    const { adapter, parts, server, list } = await boot(broken);
    expect(adapter.getSession().status).toBe("signed-in");
    expect(list.get()).toBeNull();
    await vi.waitFor(() => expect(parts.capabilities.reason?.("chat")).toBe("unreachable"));
    await expect(parts.transport.request("agents.list")).rejects.toMatchObject(unreadable);
    await expect(list.recheck(signal())).rejects.toMatchObject(unreadable);
    expect(list.get()).toBeNull();
    server.workspaces = [ws("ws_1", "active")];
    await parts.transport.request("agents.list");
    expect(adapter.workspaceId()).toBe("ws_1");
  });

  it("leaves the last list and the workspace alone in a background read, a confirmation and a switch", async () => {
    const { adapter, server, list } = await boot([ws("ws_1", "active"), ws("ws_2", "active"), ws("ws_s", "not_ready")]);
    const [known, session, offered] = [list.get(), adapter.getSession(), adapter.listWorkspaces()];
    server.workspaces = broken;
    const reads = [
      [() => list.recheck(signal()), unreadable],
      [() => adapter.confirmWorkspace(), unreadable],
      [() => adapter.switchWorkspace("ws_2"), { name: "WorkspaceSwitchIncomplete", cause: unreadable }],
    ] as const;
    for (const [read, expected] of reads) {
      expect(await read().catch((e: unknown) => e)).toMatchObject(expected);
      expect(list.get()).toBe(known);
      expect(adapter.getSession()).toBe(session);
      expect(adapter.listWorkspaces()).toBe(offered);
    }
  });
});

describe("a switch that a confirmation overtook", () => {
  it.each([
    ["still names the workspace", {}],
    ["cannot be read", { late: {} }],
    ["failed", { fail: true }],
  ])("was not completed when its answer %s", async (_name, answer) => {
    const { adapter, server } = await boot([ws("ws_1", "active"), ws("ws_2", "active")]);
    let release = () => {};
    server.hold = new Promise((resolve) => {
      release = resolve;
    });
    const switched = adapter.switchWorkspace("ws_2").catch((e: unknown) => e);
    server.hold = null;
    await adapter.confirmWorkspace();
    Object.assign(server, answer);
    release();
    expect(await switched).toBeInstanceOf(WorkspaceSwitchIncomplete);
    expect(adapter.workspaceId()).toBe("ws_1");
  });

  it("is not told apart from any other failure once the session ended", async () => {
    const { adapter, server } = await boot([ws("ws_1", "active"), ws("ws_2", "active")]);
    let release = () => {};
    server.hold = new Promise((resolve) => {
      release = resolve;
    });
    const switched = adapter.switchWorkspace("ws_2").catch((e: unknown) => e);
    server.hold = null;
    await adapter.confirmWorkspace();
    await adapter.signOut("u_1", signal());
    server.fail = true;
    release();
    const error = await switched;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(WorkspaceSwitchIncomplete);
  });
});
