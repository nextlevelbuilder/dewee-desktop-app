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

const RUNNING = { optIn: true, serverSwitch: "on", status: "running", stopped: false, paused: false, relay: "attached" };

describe("the host's Computer Use", () => {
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
      optIn: true,
      serverSwitch: "on",
      status: "unavailable",
      unavailable: "failed",
      stopped: false,
      paused: false,
    });
  });

  it("passes on the opt-in, stop, resume and try again, and nothing that answers consent", async () => {
    const host = bridge(RUNNING);
    const cu = await createComputerUseHost(host);
    await cu.setOptIn(true);
    cu.stop();
    cu.resume();
    cu.retry();
    expect(host.calls.map(([c]) => c)).toEqual([
      "computer_use_view",
      "computer_use_set_opt_in",
      "computer_use_stop",
      "computer_use_resume",
      "computer_use_retry",
    ]);
    expect(host.calls[1]?.[1]).toEqual({ on: true });
  });
});

describe("following the open workspace", () => {
  type Live = "live" | "gated";

  function map(initial: Live) {
    let availability = initial;
    const listeners = new Set<() => void>();
    return {
      get: () => availability,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      set(next: Live) {
        availability = next;
        for (const l of listeners) l();
      },
    };
  }

  it("names the workspace only while Computer Use is live there, and none otherwise", async () => {
    const host = bridge(RUNNING);
    const caps = map("gated");
    const stop = followWorkspace(
      host,
      caps,
      async () => "ws_acme",
      () => "en",
    );
    caps.set("live");
    await vi.waitFor(() => expect(host.calls).toHaveLength(2));
    caps.set("live");
    caps.set("gated");
    await vi.waitFor(() => expect(host.calls).toHaveLength(3));
    expect(host.calls).toEqual([
      ["computer_use_sync", { workspaceId: null, locale: "en" }],
      ["computer_use_sync", { workspaceId: "ws_acme", locale: "en" }],
      ["computer_use_sync", { workspaceId: null, locale: "en" }],
    ]);
    stop();
    caps.set("live");
    await new Promise((r) => setTimeout(r, 10));
    expect(host.calls).toHaveLength(3);
  });

  it("names none when no workspace is open", async () => {
    const host = bridge(RUNNING);
    const caps = map("live");
    followWorkspace(
      host,
      caps,
      () => Promise.reject(new Error("no workspace")),
      () => "vi",
    );
    await vi.waitFor(() => expect(host.calls).toEqual([["computer_use_sync", { workspaceId: null, locale: "vi" }]]));
  });
});
