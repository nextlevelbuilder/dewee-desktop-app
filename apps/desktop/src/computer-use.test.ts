import { describe, expect, it, vi } from "vitest";
import { COMPUTER_USE_EVENT, createComputerUseHost, followWorkspace } from "./computer-use";

type Call = [string, Record<string, unknown> | undefined];

function bridge(view: unknown) {
  const calls: Call[] = [];
  let emit: ((payload: unknown) => void) | null = null;
  return {
    calls,
    emit: (payload: unknown) => emit?.(payload),
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push([command, args]);
      return (command === "computer_use_view" ? view : undefined) as T;
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(COMPUTER_USE_EVENT);
      emit = handler as (payload: unknown) => void;
      return () => {};
    },
  };
}

const RUNNING = { platform: "linux", optIn: true, serverSwitch: "on", status: "running", stopped: false, paused: false, relay: "attached" };

describe("the host's Computer Use", () => {
  it("reads the macOS permission steps and passes on the person's press", async () => {
    const host = bridge(RUNNING);
    const answers: Record<string, unknown> = { computer_use_permissions: { accessibility: "asked", screenRecording: "granted" } };
    const invoke = host.invoke.bind(host);
    host.invoke = async <T>(command: string, args?: Record<string, unknown>) => {
      if (!(command in answers)) return invoke<T>(command, args);
      host.calls.push([command, args]);
      return answers[command] as T;
    };
    const cu = await createComputerUseHost(host);
    expect(await cu.permissions?.()).toEqual({ accessibility: "asked", screenRecording: "granted" });
    answers.computer_use_permissions = null;
    expect(await cu.permissions?.()).toBeNull();
    answers.computer_use_permissions = { accessibility: "denied", screenRecording: "granted" };
    expect(await cu.permissions?.()).toBeNull();
    await cu.requestPermission?.("screen-recording");
    expect(await cu.restartApp?.()).toBe("restarting");
    expect(host.calls).toContainEqual(["computer_use_request_permission", { permission: "screen-recording" }]);
    expect(host.calls).toContainEqual(["computer_use_restart_app", undefined]);
  });

  it("says when unsent work holds the restart, and passes on any other failure", async () => {
    const host = bridge(RUNNING);
    const invoke = host.invoke.bind(host);
    let refusal = "unsent-work";
    host.invoke = async <T>(command: string, args?: Record<string, unknown>) => {
      if (command === "computer_use_restart_app") throw refusal;
      return invoke<T>(command, args);
    };
    const cu = await createComputerUseHost(host);
    expect(await cu.restartApp?.()).toBe("unsent-work");
    refusal = "no";
    await expect(cu.restartApp?.()).rejects.toBe("no");
  });

  it("turns the virtual screen on through its own command", async () => {
    const virtualScreen = { optIn: false, status: "off", stopped: false, paused: false };
    const host = bridge({ ...RUNNING, virtualScreen });
    const cu = await createComputerUseHost(host);
    expect(cu.view().virtualScreen).toEqual(virtualScreen);
    await cu.setVirtualScreen?.(true);
    expect(host.calls).toContainEqual(["computer_use_set_virtual_screen", { on: true }]);
  });

  it("shows the host's view and follows its changes", async () => {
    const host = bridge({ optIn: false, serverSwitch: "unknown", status: "off", stopped: false, paused: false });
    const cu = await createComputerUseHost(host);
    expect(cu.view().status).toBe("off");
    const seen = vi.fn();
    cu.subscribe(seen);
    host.emit(RUNNING);
    expect(cu.view()).toEqual(RUNNING);
    expect(seen).toHaveBeenCalledTimes(1);
    // The same view again, or one that is not a view, changes nothing.
    host.emit({ ...RUNNING });
    host.emit({ status: "running" });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("reads anything it does not know as unavailable or leaves it out", async () => {
    const host = bridge({ ...RUNNING, status: "unavailable", unavailable: "something-new", notConnected: "nope", relay: "x" });
    const cu = await createComputerUseHost(host);
    expect(cu.view()).toEqual({
      platform: "linux",
      optIn: true,
      serverSwitch: "on",
      status: "unavailable",
      unavailable: "failed",
      stopped: false,
      paused: false,
    });
  });

  it("passes on the opt-in, stop, resume, try again and dismiss, and nothing that answers consent", async () => {
    const host = bridge(RUNNING);
    const cu = await createComputerUseHost(host);
    await cu.setOptIn(true);
    cu.stop();
    cu.stopGrant?.("g-1");
    cu.pause();
    cu.resume();
    cu.retry();
    cu.dismissGrantFailed();
    cu.keepAwake?.(60);
    cu.keepAwake?.(null);
    expect(host.calls.slice(-2)).toEqual([
      ["computer_use_keep_awake", { minutes: 60 }],
      ["computer_use_keep_awake", { minutes: null }],
    ]);
    expect(host.calls.map(([c]) => c)).toEqual([
      "computer_use_view",
      "computer_use_set_opt_in",
      "computer_use_stop",
      "computer_use_stop_grant",
      "computer_use_pause",
      "computer_use_resume",
      "computer_use_retry",
      "computer_use_dismiss_grant_failed",
      "computer_use_keep_awake",
      "computer_use_keep_awake",
    ]);
    expect(host.calls[1]?.[1]).toEqual({ on: true });
  });
});

describe("following the open workspace", () => {
  function changes() {
    const listeners = new Set<() => void>();
    return {
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      change() {
        for (const l of listeners) l();
      },
    };
  }

  it("names the open workspace whatever the capability map says, once per change", async () => {
    const host = bridge(RUNNING);
    const caps = changes();
    let open = "ws_acme";
    const stop = followWorkspace(
      host,
      caps,
      async () => open,
      () => "en",
    );
    await vi.waitFor(() => expect(host.calls).toHaveLength(1));
    caps.change();
    open = "ws_beta";
    caps.change();
    await vi.waitFor(() => expect(host.calls).toHaveLength(2));
    expect(host.calls).toEqual([
      ["computer_use_sync", { workspaceId: "ws_acme", locale: "en" }],
      ["computer_use_sync", { workspaceId: "ws_beta", locale: "en" }],
    ]);
    stop();
    open = "ws_gamma";
    caps.change();
    await new Promise((r) => setTimeout(r, 10));
    expect(host.calls).toHaveLength(2);
  });

  it("keeps the last workspace when it cannot be looked up for now", async () => {
    const host = bridge(RUNNING);
    const caps = changes();
    let lookup: () => Promise<string> = async () => "ws_acme";
    followWorkspace(
      host,
      caps,
      () => lookup(),
      () => "vi",
    );
    await vi.waitFor(() => expect(host.calls).toHaveLength(1));
    lookup = () => Promise.reject(new Error("offline"));
    caps.change();
    await new Promise((r) => setTimeout(r, 10));
    expect(host.calls).toEqual([["computer_use_sync", { workspaceId: "ws_acme", locale: "vi" }]]);
  });
});
