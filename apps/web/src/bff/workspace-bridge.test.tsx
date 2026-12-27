// @vitest-environment jsdom
import { App, CONFIRM_RETRY_MS, connectWorkspaces, createRouter, type Runtime, SignInAdapterProvider, useSession } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type BffParts, probeBff } from "./bff-runtime";

const SESSION = {
  signIn: "available",
  issuer: "https://issuer.example",
  session: { user: { id: "u_1", email: "an@example.com", displayName: "An" }, expiresAt: "" },
  csrfToken: "c".repeat(43),
};
const ACME = { id: "ws_1", name: "Acme", status: "active" };
const BETA = { id: "ws_2", name: "Beta", status: "ready" };

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

let disconnect: () => void = () => {};
afterEach(() => {
  disconnect();
  cleanup();
  useSession.getState().setSession(null, null);
});

/** The real app on BFF parts with the bridge connected; `list(n)` answers the n-th fresh workspace read. */
async function mount(list: (n: number) => Response | Promise<Response>) {
  const calls: string[] = [];
  let fresh = 0;
  const fetch: typeof globalThis.fetch = async (input) => {
    const path = String(input);
    calls.push(path);
    if (path === "/bff/session") return Response.json(SESSION);
    if (path === "/bff/api/workspaces?fresh=1") {
      fresh += 1;
      return list(fresh);
    }
    if (path === "/bff/api/workspaces") return list(0);
    if (path.endsWith("/capabilities")) return Response.json({ features: { chat: { state: "on" } } });
    if (path.endsWith("/agents")) return Response.json({ agents: [] });
    return Response.json({ sessions: [] });
  };
  const probe = await probeBff({ fetch, nav: { assign: () => {}, returnPath: () => "/", reload: () => {} }, timeoutMs: 1_000 });
  if (probe.status !== "ready") throw new Error("probe");
  const bff: BffParts = probe.bff;
  disconnect = connectWorkspaces(bff.adapter);
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    ...bff.parts,
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  window.history.pushState(null, "", "/agents");
  render(
    <SignInAdapterProvider adapter={bff.adapter}>
      <App runtime={runtime} router={createRouter("browser")} />
    </SignInAdapterProvider>,
  );
  return { bff, calls };
}

async function pick(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: /Switch workspace/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitemradio", { name: new RegExp(name) }));
  });
}

describe("workspace menu on the web", () => {
  it("lists every open workspace and switches through the BFF adapter", async () => {
    const { bff, calls } = await mount(() => Response.json({ workspaces: [ACME, BETA] }));
    await pick("Beta");
    expect(await screen.findByRole("button", { name: "Switch workspace: Beta" })).toBeTruthy();
    expect(bff.adapter.workspaceId()).toBe("ws_2");
    expect(useSession.getState().workspaceUnconfirmed).toBe(false);
    // Membership was read again for the switch, and the screen now reads the new workspace.
    expect(calls.filter((c) => c === "/bff/api/workspaces?fresh=1")).toHaveLength(2);
    await waitFor(() => expect(calls).toContain("/bff/api/workspaces/ws_2/agents"));
  });

  it("stays in the current workspace and says so when the server refuses the switch", async () => {
    await mount((n) => Response.json({ workspaces: n === 1 ? [ACME, BETA] : [ACME] }));
    await pick("Beta");
    expect(await screen.findAllByText("Couldn't switch to Beta. You're still in Acme.")).not.toHaveLength(0);
    expect(screen.getByRole("button", { name: "Switch workspace: Acme" })).toBeTruthy();
    expect(useSession.getState().workspaceUnconfirmed).toBe(false);
    // The menu no longer offers the workspace that was refused.
    expect(useSession.getState().workspaces.map((w) => w.id)).toEqual(["ws_1"]);
  });

  it("holds side effects after a switch without a definite answer until the active workspace is confirmed", async () => {
    let release: () => void = () => {};
    const confirmed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bff } = await mount((n) => {
      if (n === 2) return Response.json({ error: { code: "internal" } }, { status: 503 });
      if (n === 3) release();
      return Response.json({ workspaces: [ACME, BETA] });
    });
    const held: boolean[] = [];
    const unsubscribe = useSession.subscribe((s) => held.push(s.workspaceUnconfirmed));
    await pick("Beta");
    await confirmed;
    await waitFor(() => expect(useSession.getState().workspaceUnconfirmed).toBe(false));
    unsubscribe();
    // Held while unknown, released once the adapter re-read the list and reported Acme.
    expect(held).toContain(true);
    expect(bff.adapter.workspaceId()).toBe("ws_1");
    expect(useSession.getState().workspace?.id).toBe("ws_1");
  });
});

describe("a workspace answer without a list", () => {
  const NO_WORKSPACE = /No workspace is open yet|You aren't in any workspace yet/;

  it("claims no refusal for a switch, and keeps the menu's list", async () => {
    let release: () => void = () => {};
    const confirming = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mount(async (n) => {
      if (n === 2) return Response.json({});
      if (n === 3) await confirming;
      return Response.json({ workspaces: [ACME, BETA] });
    });
    await pick("Beta");
    expect(await screen.findAllByText(/^Couldn't confirm the switch to Beta/)).not.toHaveLength(0);
    expect(screen.queryByText(/Couldn't switch/)).toBeNull();
    expect(useSession.getState().workspaces.map((w) => w.id)).toEqual(["ws_1", "ws_2"]);
    release();
    await waitFor(() => expect(useSession.getState().workspaceUnconfirmed).toBe(false));
    expect(useSession.getState().workspace?.id).toBe("ws_1");
    expect(screen.queryByText(/Couldn't switch/)).toBeNull();
  });

  it("does not move the person when the list that confirms the workspace has a broken entry", async () => {
    const { bff } = await mount((n) => {
      if (n === 2) return Response.json({ error: { code: "internal" } }, { status: 503 });
      if (n === 3) return Response.json({ workspaces: [{ id: "ws_1", name: "Acme" }, BETA] });
      return Response.json({ workspaces: [ACME, BETA] });
    });
    await pick("Beta");
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(bff.adapter.workspaceId()).toBe("ws_1");
    expect(useSession.getState()).toMatchObject({ workspace: { id: "ws_1" }, workspaceUnconfirmed: true });
    // The next confirmation can be read.
    await waitFor(() => expect(useSession.getState().workspaceUnconfirmed).toBe(false), { timeout: 4_000 });
    expect(useSession.getState().workspace?.id).toBe("ws_1");
  });

  it.each([
    ["{}", {}, false],
    ["a broken entry", { workspaces: [null] }, false],
    ["an empty list", { workspaces: [] }, true],
  ])("says at a first sign-in that the person has no workspace only for a list: %s", async (_name, answer, none) => {
    const { bff } = await mount(() => Response.json(answer));
    await waitFor(() => expect(bff.parts.capabilities.reason?.("chat")).toBe(none ? "no-workspace" : "unreachable"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryAllByText(NO_WORKSPACE).length > 0).toBe(none);
  });
});

describe("workspace menu timeout", () => {
  /** The shell's switch time limit (`LOAD_TIMEOUT_MS` in the app-core shell). */
  const SHELL_SWITCH_TIMEOUT_MS = 15_000;
  const REFUSED = "Couldn't switch to Beta. You're still in Acme.";
  const NOT_COMPLETED = "The switch to Beta was not completed. You're still in Acme.";

  it.each([
    ["still names it: the app itself gave the switch up", [ACME, BETA], NOT_COMPLETED],
    ["cannot be read: nobody refused the switch", undefined, NOT_COMPLETED],
    ["no longer has it open: the switch was refused", [ACME], REFUSED],
  ])(
    "keeps the confirmed workspace when a switch the shell gave up on answers late, and says so when the list %s",
    async (_name, late, said) => {
      let answerSwitch: () => void = () => {};
      const { bff } = await mount((n) => {
        if (n !== 2) return Response.json({ workspaces: [ACME, BETA] });
        // The switch's membership read stalls until the test answers it.
        return new Promise<Response>((resolve) => {
          answerSwitch = () => resolve(Response.json({ workspaces: late }));
        });
      });
      const held: boolean[] = [];
      const unsubscribe = useSession.subscribe((s) => held.push(s.workspaceUnconfirmed));
      fireEvent.click(await screen.findByRole("button", { name: /Switch workspace/ }));
      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByRole("menuitemradio", { name: /Beta/ }));
        await act(() => vi.advanceTimersByTimeAsync(SHELL_SWITCH_TIMEOUT_MS));
      } finally {
        vi.useRealTimers();
      }
      // The bridge re-read the list and confirmed Acme: side effects are released.
      await waitFor(() => expect(useSession.getState().workspaceUnconfirmed).toBe(false));
      expect(useSession.getState().workspace?.id).toBe("ws_1");
      unsubscribe();
      expect(held).toContain(true);
      // The stalled switch answers now; it was overtaken and changes nothing.
      await act(async () => {
        answerSwitch();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(bff.adapter.workspaceId()).toBe("ws_1");
      expect(useSession.getState().workspace?.id).toBe("ws_1");
      expect(useSession.getState().lateSwitch).toBeNull();
      // The menu keeps the newer list, which confirmed the workspace.
      expect(bff.adapter.listWorkspaces().map((w) => w.id)).toEqual(["ws_1", "ws_2"]);
      for (const text of [REFUSED, NOT_COMPLETED]) {
        const told = screen.queryAllByText(text);
        if (text === said) expect(told).not.toHaveLength(0);
        else expect(told).toHaveLength(0);
      }
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryAllByText(said)).toHaveLength(0));
    },
  );

  it("says that a switch was not completed when it fails late, before the next confirmation starts", async () => {
    const failed = () => Response.json({ error: { code: "internal" } }, { status: 503 });
    let failSwitch: () => void = () => {};
    let failConfirmation: () => void = () => {};
    let reads = 0;
    await mount((n) => {
      reads = n;
      // 2: a first choice fails in time. 3: its confirmation fails too, so the next one waits.
      if (n === 2) return failed();
      if (n === 3) return new Promise<Response>((resolve) => (failConfirmation = () => resolve(failed())));
      if (n === 4) return new Promise<Response>((resolve) => (failSwitch = () => resolve(failed())));
      return Response.json({ workspaces: [ACME, BETA] });
    });
    fireEvent.click(await screen.findByRole("button", { name: /Switch workspace/ }));
    vi.useFakeTimers();
    try {
      const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Beta/ }));
      await pass(0);
      expect(reads).toBe(3);
      // A failure in time is not told as a switch that was not completed.
      expect(screen.queryAllByText(/^Couldn't confirm the switch to Beta/)).not.toHaveLength(0);
      expect(screen.queryAllByText(NOT_COMPLETED)).toHaveLength(0);
      // The second choice starts, and the first one's confirmation fails just before it times out.
      fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Beta/ }));
      await pass(SHELL_SWITCH_TIMEOUT_MS - 1);
      failConfirmation();
      await pass(1);
      expect(reads).toBe(4);
      failSwitch();
      await pass(0);
      expect(useSession.getState()).toMatchObject({ workspaceUnconfirmed: true, switchFailed: { reason: "timeout" } });
      expect(reads).toBe(4);
      await pass(CONFIRM_RETRY_MS[0]);
      expect(reads).toBe(5);
      expect(useSession.getState()).toMatchObject({ workspace: { id: "ws_1" }, workspaceUnconfirmed: false });
      expect(screen.queryAllByText(NOT_COMPLETED)).not.toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("workspace bridge", () => {
  it("retries confirming with backoff until the list can be read", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const confirm = vi.fn();
    let attempts = 0;
    const adapter = {
      getSession: () => ({ status: "signed-in" as const, account: {} as never }),
      subscribe: () => () => {},
      listWorkspaces: () => [{ id: "ws_1", name: "Acme" }],
      onWorkspacesChanged: () => () => {},
      switchWorkspace: async () => ({ id: "ws_1", name: "Acme" }),
      confirmWorkspace: vi.fn(async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("offline");
        return { id: "ws_1", name: "Acme" };
      }),
    };
    useSession.getState().setSession({ id: "u_1", name: "An" }, { id: "ws_1", name: "Acme" });
    disconnect = connectWorkspaces(adapter, {
      confirm: (ws) => {
        confirm(ws);
        useSession.setState({ workspaceUnconfirmed: false });
      },
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return () => {};
      },
    });
    expect(useSession.getState().workspacesListed).toBe(true);
    useSession.setState({ workspaceUnconfirmed: true });
    await waitFor(() => expect(timers).toHaveLength(1));
    // Other store changes while a retry waits do not start another read.
    useSession.getState().setInboxCount(2);
    expect(adapter.confirmWorkspace).toHaveBeenCalledTimes(1);
    timers[0]?.fn();
    await waitFor(() => expect(timers).toHaveLength(2));
    timers[1]?.fn();
    await waitFor(() => expect(confirm).toHaveBeenCalledWith({ id: "ws_1", name: "Acme" }));
    expect(timers.map((t) => t.ms)).toEqual([CONFIRM_RETRY_MS[0], CONFIRM_RETRY_MS[1]]);
  });

  it("lets a switch begun meanwhile answer for itself, and confirms afterwards if that leaves the workspace unknown", async () => {
    const ACME_WS = { id: "ws_1", name: "Acme" };
    const answers: ((active: typeof ACME_WS) => void)[] = [];
    const timers: (() => void)[] = [];
    const adapter = {
      getSession: () => ({ status: "signed-in" as const, account: {} as never }),
      subscribe: () => () => {},
      listWorkspaces: () => [ACME_WS],
      onWorkspacesChanged: () => () => {},
      switchWorkspace: async () => ACME_WS,
      confirmWorkspace: vi.fn(() => new Promise<typeof ACME_WS>((resolve) => answers.push(resolve))),
    };
    const confirm = vi.fn(() => useSession.setState({ workspaceUnconfirmed: false }));
    useSession.getState().setSession({ id: "u_1", name: "An" }, ACME_WS);
    disconnect = connectWorkspaces(adapter, {
      confirm,
      setTimer: (fn) => {
        timers.push(fn);
        return () => {};
      },
    });
    // The switch ends unconfirmed some microtasks after the confirmation came: none of them may lose it.
    for (let ticks = 0; ticks <= 6; ticks++) {
      const before = answers.length;
      confirm.mockClear();
      useSession.setState({ workspaceUnconfirmed: true });
      expect(answers).toHaveLength(before + 1);
      useSession.setState({ switchingTo: { id: "ws_2", name: "Beta" } });
      answers[before]?.(ACME_WS);
      // The bridge hears of the answer before the switch ends.
      await Promise.resolve();
      expect(confirm).not.toHaveBeenCalled();
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      useSession.setState({ switchingTo: null });
      await waitFor(() => expect(answers).toHaveLength(before + 2));
      expect(confirm).not.toHaveBeenCalled();
      answers[before + 1]?.(ACME_WS);
      await waitFor(() => expect(confirm).toHaveBeenCalledWith(ACME_WS));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(timers).toHaveLength(0);
  });

  it("asks nothing more once it is disconnected while a confirmation is pending", async () => {
    let answer: (active: { id: string; name: string }) => void = () => {};
    const adapter = {
      getSession: () => ({ status: "signed-in" as const, account: {} as never }),
      subscribe: () => () => {},
      listWorkspaces: () => [{ id: "ws_1", name: "Acme" }],
      onWorkspacesChanged: () => () => {},
      switchWorkspace: async (id: string) => ({ id, name: id }),
      confirmWorkspace: vi.fn(
        () =>
          new Promise<{ id: string; name: string }>((resolve) => {
            answer = resolve;
          }),
      ),
    };
    useSession.getState().setSession({ id: "u_1", name: "An" }, { id: "ws_1", name: "Acme" });
    const stop = connectWorkspaces(adapter);
    useSession.setState({ workspaceUnconfirmed: true });
    expect(adapter.confirmWorkspace).toHaveBeenCalledTimes(1);
    stop();
    answer({ id: "ws_1", name: "Acme" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(adapter.confirmWorkspace).toHaveBeenCalledTimes(1);
    expect(useSession.getState().workspaceUnconfirmed).toBe(true);
  });

  it("publishes nothing while signed out, whatever list the host still holds", () => {
    const heard = new Set<() => void>();
    let signedIn = false;
    const adapter = {
      getSession: () => (signedIn ? { status: "signed-in" as const, account: {} as never } : { status: "signed-out" as const }),
      subscribe: (listener: () => void) => {
        heard.add(listener);
        return () => heard.delete(listener);
      },
      listWorkspaces: () => [{ id: "ws_1", name: "Acme" }],
      onWorkspacesChanged: () => () => {},
      switchWorkspace: async (id: string) => ({ id, name: id }),
      confirmWorkspace: async () => null,
    };
    disconnect = connectWorkspaces(adapter);
    for (const listener of heard) listener();
    expect(useSession.getState()).toMatchObject({ workspaces: [], workspacesListed: false, switcher: null });
    signedIn = true;
    for (const listener of heard) listener();
    expect(useSession.getState().workspaces.map((w) => w.id)).toEqual(["ws_1"]);
  });

  it("publishes the list again after the shell resets it", () => {
    const adapter = {
      getSession: () => ({ status: "signed-in" as const, account: {} as never }),
      subscribe: () => () => {},
      listWorkspaces: () => [
        { id: "ws_1", name: "Acme" },
        { id: "ws_2", name: "Beta" },
      ],
      onWorkspacesChanged: () => () => {},
      switchWorkspace: async (id: string) => ({ id, name: id }),
      confirmWorkspace: async () => null,
    };
    useSession.getState().setSession({ id: "u_1", name: "An" }, { id: "ws_1", name: "Acme" });
    disconnect = connectWorkspaces(adapter);
    useSession.setState({ workspaces: [], workspacesListed: false, switcher: null });
    expect(useSession.getState().workspacesListed).toBe(true);
    expect(useSession.getState().switcher).toBe(adapter.switchWorkspace);
    expect(useSession.getState().workspaces.map((w) => w.id)).toEqual(["ws_1", "ws_2"]);
  });
});
