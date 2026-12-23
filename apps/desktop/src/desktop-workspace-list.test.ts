import { WorkspaceSwitchRefused } from "@dewee/app-core";
import { relayCodeOf } from "@dewee/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIRM_LIMIT_MS, createDesktopSession, OPEN_COMMAND_LIMIT_MS } from "./desktop-session";
import { type Account, createHost, hold, LAN, MINH, signal, ws } from "./workspace-host.test-utils";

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

const OWN = { ...LAN, workspace: { id: "ws_1", name: "One" } };
const OPEN = [ws("ws_1", "active"), ws("ws_2", "active"), ws("ws_3", "active")];
const flush = () => vi.advanceTimersByTimeAsync(0);
/** What a promise came to so far. */
const outcome = <T>(promise: Promise<T>) => {
  const seen: { value?: T; error?: unknown; done: boolean } = { done: false };
  promise.then(
    (value) => Object.assign(seen, { value, done: true }),
    (error: unknown) => Object.assign(seen, { error, done: true }),
  );
  return seen;
};
const opened = (host: ReturnType<typeof createHost>) => host.calls.filter((c) => c.command === "auth_open_workspace").map((c) => c.args);

describe("confirming the workspace while the host still opens one", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["the workspace it opened", OPEN, "ws_2"],
    ["the one still in use after a refusal", [ws("ws_1", "active")], "ws_1"],
  ])("waits for the command, then names %s", async (_name, list, active) => {
    vi.useFakeTimers();
    const { host, workspaces } = await boot(OPEN, OWN);
    const release = hold(host, "auth_open_workspace");
    const choice = outcome(workspaces.switchWorkspace("ws_2"));
    const confirmed = outcome(workspaces.confirmWorkspace());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(confirmed.done).toBe(false);
    host.workspaces = list;
    release();
    await flush();
    expect(choice.done).toBe(true);
    expect(confirmed.value?.id).toBe(active);
  });

  it("sends a second choice only after the first is answered, and never past a move the person did not see", async () => {
    vi.useFakeTimers();
    for (const [list, sent, active] of [
      [[ws("ws_1", "active"), ws("ws_3", "active")], ["ws_2", "ws_3"], "ws_3"],
      [OPEN, ["ws_2", "ws_3"], "ws_2"],
    ] as const) {
      const { host, workspaces, workspace } = await boot(OPEN, OWN);
      const release = hold(host, "auth_open_workspace");
      outcome(workspaces.switchWorkspace("ws_2"));
      const second = outcome(workspaces.switchWorkspace("ws_3"));
      const confirmed = outcome(workspaces.confirmWorkspace());
      await flush();
      expect(opened(host)).toHaveLength(1);
      host.workspaces = [...list];
      release();
      await flush();
      expect(opened(host)).toEqual(sent.map((workspaceId) => ({ workspaceId, from: "ws_1" })));
      expect(workspace()?.id).toBe(active);
      expect(confirmed.value?.id).toBe(active);
      if (active === "ws_3") expect(second.value?.id).toBe("ws_3");
      else expect(second.error).toBeInstanceOf(WorkspaceSwitchRefused);
    }
  });

  it.each([
    ["an instant", false],
    ["a slow", true],
  ])("also waits for a choice made while it was already waiting, with %s list read after a refusal", async (_name, slow) => {
    vi.useFakeTimers();
    const { host, workspaces } = await boot(OPEN, OWN);
    const releaseFirst = hold(host, "auth_open_workspace");
    const first = outcome(workspaces.switchWorkspace("ws_2"));
    const confirmed = outcome(workspaces.confirmWorkspace());
    await flush();
    const second = outcome(workspaces.switchWorkspace("ws_3"));
    host.workspaces = [ws("ws_1", "active")];
    const releaseList = slow ? hold(host, "client_workspaces") : () => {};
    releaseFirst();
    const releaseSecond = hold(host, "auth_open_workspace");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.error).toBeInstanceOf(WorkspaceSwitchRefused);
    expect(opened(host)).toHaveLength(2);
    expect([second.done, confirmed.done]).toEqual([false, false]);
    releaseSecond();
    await flush();
    // The refusal is known, so the person hears of it without waiting for the list.
    expect(second.error).toBeInstanceOf(WorkspaceSwitchRefused);
    expect(confirmed.value?.id).toBe("ws_1");
    releaseList();
    await flush();
    expect(workspaces.listWorkspaces().map((w) => w.id)).toEqual(["ws_1"]);
  });

  it("opens the same workspace once more without harm when the person tries again", async () => {
    vi.useFakeTimers();
    const { host, workspaces } = await boot(OPEN, OWN);
    const release = hold(host, "auth_open_workspace");
    const tries = [outcome(workspaces.switchWorkspace("ws_2")), outcome(workspaces.switchWorkspace("ws_2"))];
    await flush();
    release();
    await flush();
    expect(tries.map((t) => t.value?.id)).toEqual(["ws_2", "ws_2"]);
  });

  it("stops waiting for a command whose answer was lost, and then goes by the host's session", async () => {
    vi.useFakeTimers();
    const { host, workspaces } = await boot(OPEN, OWN);
    hold(host, "auth_open_workspace");
    outcome(workspaces.switchWorkspace("ws_2"));
    const confirmed = outcome(workspaces.confirmWorkspace());
    await vi.advanceTimersByTimeAsync(OPEN_COMMAND_LIMIT_MS - 1);
    expect(confirmed.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(confirmed.value?.id).toBe("ws_1");
  });

  it("fails, to be asked again, when the host does not say which one is active", async () => {
    vi.useFakeTimers();
    const { host, workspaces } = await boot(OPEN, OWN);
    const release = hold(host, "auth_session");
    const confirmed = outcome(workspaces.confirmWorkspace());
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS);
    expect(confirmed.error).toBeInstanceOf(Error);
    release();
    await expect(workspaces.confirmWorkspace()).resolves.toMatchObject({ id: "ws_1" });
  });

  it.each([
    ["a sign-out", null, null],
    ["another account", { ...MINH, workspace: { id: "ws_m", name: "M" } }, "ws_m"],
  ] as const)("waits no longer after %s, and sends nothing chosen before it", async (_name, next, active) => {
    vi.useFakeTimers();
    const { host, workspaces } = await boot(OPEN, OWN);
    hold(host, "auth_open_workspace");
    outcome(workspaces.switchWorkspace("ws_2"));
    const second = outcome(workspaces.switchWorkspace("ws_3"));
    const confirmed = outcome(workspaces.confirmWorkspace());
    await flush();
    host.become(next);
    await flush();
    expect(confirmed.done).toBe(true);
    expect(confirmed.value?.id ?? null).toBe(active);
    expect(second.error).toBeInstanceOf(WorkspaceSwitchRefused);
    expect(opened(host)).toHaveLength(1);
  });

  it("does not take a workspace for the chosen one when the host names another", async () => {
    const { host, workspaces, workspace } = await boot(OPEN, OWN);
    host.openInstead = "ws_3";
    const error = await workspaces.switchWorkspace("ws_2").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    // Not a refusal: the person is no longer where they were.
    expect(error).not.toBeInstanceOf(WorkspaceSwitchRefused);
    expect(workspace()?.id).toBe("ws_3");
  });
});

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
    // It says that it leaves none, so it can never replace a workspace.
    expect(host.calls.find((c) => c.command === "auth_open_workspace")?.args).toEqual({ workspaceId: "ws_a", from: null });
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

  it("asks a suspended workspace for nothing, and never moves to another one by itself", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, adapter, capabilities, transport, list, workspace } = await boot([ws("ws_1", "active"), ws("ws_2", "active")], own);
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));
    const session = adapter.getSession();
    host.workspaces = [ws("ws_1", "suspended"), ws("ws_2", "active")];
    await list.recheck(signal());
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    host.calls.length = 0;
    await expect(transport.request("agents.list")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(transport.request("chat.abort", { sessionKey: "s1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await list.recheck(signal());
    capabilities.refresh();
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    expect(asked(host)).toEqual([]);
    expect(count(host, "auth_open_workspace")).toBe(0);
    expect(adapter.getSession()).toBe(session);
    expect(workspace()?.id).toBe("ws_1");
    expect(list.get()?.open.map((w) => w.id)).toEqual(["ws_2"]);
  });

  it("stays in a stored workspace that is suspended when the app starts, and learns that at once", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, capabilities, list, workspace } = await boot([ws("ws_1", "suspended"), ws("ws_2", "active")], own);
    // The server's refusal of the first read is enough: nobody had to ask for the list.
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    expect(list.get()).toMatchObject({ open: [{ id: "ws_2" }], waiting: [{ id: "ws_1", status: "suspended" }] });
    expect(workspace()?.id).toBe("ws_1");
    expect(count(host, "auth_open_workspace")).toBe(0);
    expect(asked(host)).toEqual(["ws_1"]);
  });

  it("sends no message to a workspace that took the place of the one it was written in", async () => {
    const { host, transport, list, workspace } = await boot([ws("ws_1", "suspended"), ws("ws_2", "active")], OWN);
    await list.recheck(signal());
    const reads = count(host, "client_workspaces");
    const release = hold(host, "client_workspaces");
    const send = transport.request("chat.send", { agentId: "quote", sessionKey: "s-1", message: "Xin chào" }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(count(host, "client_workspaces")).toBe(reads + 1));
    host.become({ ...LAN, workspace: { id: "ws_2", name: "Two" } });
    release();
    expect(relayCodeOf(await send)).toBe("no_workspace");
    expect(workspace()?.id).toBe("ws_2");
    expect(count(host, "client_stream")).toBe(0);
  });

  it("keeps the server's reason when the list cannot be read either, until it can", async () => {
    const host = createHost([ws("ws_1", "suspended")], { ...LAN, workspace: { id: "ws_1", name: "One" } });
    host.fail = true;
    const { capabilities } = await start(host);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("workspace-inactive"));
    host.fail = false;
    capabilities.refresh();
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
  });

  it("leaves a suspended workspace when the person says so, and comes back to it later", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, capabilities, workspaces, list, workspace } = await boot([ws("ws_1", "suspended"), ws("ws_2", "active")], own);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    expect(workspaces.listWorkspaces().map((w) => w.id)).toEqual(["ws_2"]);
    await expect(workspaces.switchWorkspace("ws_2")).resolves.toEqual({ id: "ws_2", name: "Name ws_2" });
    expect(host.calls.find((c) => c.command === "auth_open_workspace")?.args).toEqual({ workspaceId: "ws_2", from: "ws_1" });
    await vi.waitFor(() => expect(capabilities.get("chat")).toBe("live"));

    host.workspaces = [ws("ws_1", "active"), ws("ws_2", "active")];
    await list.recheck(signal());
    expect(workspace()?.id).toBe("ws_2");
    expect(workspaces.listWorkspaces().map((w) => w.id)).toEqual(["ws_1", "ws_2"]);
    await workspaces.switchWorkspace("ws_1");
    expect(workspace()?.id).toBe("ws_1");
    expect((await start(host)).workspace()?.id).toBe("ws_1");
  });

  it("stays where it is when the host refuses or cannot make a switch, and lists what is open now", async () => {
    const own = { ...LAN, workspace: { id: "ws_1", name: "One" } };
    const { host, workspaces, list, workspace } = await boot([ws("ws_1", "active"), ws("ws_2", "active")], own);
    await list.recheck(signal());
    host.workspaces = [ws("ws_1", "active"), ws("ws_2", "suspended")];
    await expect(workspaces.switchWorkspace("ws_2")).rejects.toBeInstanceOf(WorkspaceSwitchRefused);
    await vi.waitFor(() => expect(workspaces.listWorkspaces().map((w) => w.id)).toEqual(["ws_1"]));
    // The host writes nothing when it fails, so the workspace in use is known.
    host.workspaces = [ws("ws_1", "active"), ws("ws_2", "active")];
    host.failOpen = true;
    await expect(workspaces.switchWorkspace("ws_2")).rejects.toBeInstanceOf(WorkspaceSwitchRefused);
    expect(workspace()?.id).toBe("ws_1");
    await expect(workspaces.confirmWorkspace()).resolves.toMatchObject({ id: "ws_1" });
  });

  it("leaves no failure unhandled when the list cannot be read after a refusal", async () => {
    const { host, workspaces, list } = await boot([ws("ws_1", "active"), ws("ws_2", "active")], OWN);
    await list.recheck(signal());
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      host.workspaces = [ws("ws_1", "active")];
      host.fail = true;
      const reads = count(host, "client_workspaces");
      await expect(workspaces.switchWorkspace("ws_2")).rejects.toBeInstanceOf(WorkspaceSwitchRefused);
      await vi.waitFor(() => expect(count(host, "client_workspaces")).toBe(reads + 1));
      // Unhandled rejections are reported once the microtasks are done.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("learns the host's session after a refusal, even when its announcement never came", async () => {
    const { host, capabilities, list, workspace } = await boot([ws("ws_a", "not_ready")]);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("no-workspace"));
    host.workspaces = [ws("ws_a", "active"), ws("ws_b", "active")];
    const release = hold(host, "auth_open_workspace");
    const check = list.recheck(signal());
    await vi.waitFor(() => expect(count(host, "auth_open_workspace")).toBe(1));
    // Another command of the same session opened one first; this page did not hear of it.
    host.account = { ...LAN, workspace: { id: "ws_b", name: "Name ws_b" } };
    host.unheard += 1;
    release();
    await check;
    expect(workspace()?.id).toBe("ws_b");
    expect(list.get()?.open).toHaveLength(2);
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

  const MALFORMED = [
    ["without a list", {}],
    ["with a broken entry", { workspaces: [{ id: "ws_1", name: "One" }, ws("ws_2", "active")] }],
  ] as const;
  it.each(MALFORMED)("cannot read an answer %s: it keeps what it knew and opens nothing", async (_name, answer) => {
    const { host, workspaces, list, workspace } = await boot(OPEN, OWN);
    await list.recheck(signal());
    const [known, offered] = [list.get(), workspaces.listWorkspaces()];
    host.malformed = answer;
    await expect(list.recheck(signal())).rejects.toMatchObject({ clientReason: "unexpected-answer" });
    expect(list.get()).toBe(known);
    expect(workspaces.listWorkspaces()).toBe(offered);
    // A refused choice reads the list again; this answer takes nothing off the menu.
    host.workspaces = [ws("ws_1", "active")];
    const reads = count(host, "client_workspaces");
    await expect(workspaces.switchWorkspace("ws_2")).rejects.toBeInstanceOf(WorkspaceSwitchRefused);
    await vi.waitFor(() => expect(count(host, "client_workspaces")).toBe(reads + 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workspaces.listWorkspaces()).toBe(offered);
    expect(workspace()?.id).toBe("ws_1");
  });

  it.each(MALFORMED)("does not say at a first sign-in that there is no workspace for an answer %s", async (_name, answer) => {
    const host = createHost([ws("ws_1", "active")]);
    host.malformed = answer;
    const { capabilities, list, workspace } = await start(host);
    await vi.waitFor(() => expect(capabilities.reason("chat")).toBe("unreachable"));
    expect(list.get()).toBeNull();
    expect(count(host, "auth_open_workspace")).toBe(0);
    host.malformed = null;
    await list.recheck(signal());
    expect(workspace()?.id).toBe("ws_1");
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
