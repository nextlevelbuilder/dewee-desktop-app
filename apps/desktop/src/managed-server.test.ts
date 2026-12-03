import type { ManagedServer } from "@dewee/app-core";
import { describe, expect, it, vi } from "vitest";
import type { HostBridge } from "./desktop-session";
import { loadManagedServer, MANAGED_SERVER_WAIT_MS } from "./managed-server";

function bridge(answer: () => unknown): HostBridge & { commands: string[] } {
  const commands: string[] = [];
  return {
    commands,
    async invoke<T>(command: string) {
      commands.push(command);
      return answer() as T;
    },
    async listen() {
      return () => {};
    },
    channel: () => ({}),
    invokeBytes: () => Promise.reject(new Error("unexpected upload")),
  };
}

const LOCKED = {
  state: "set",
  server: { origin: "https://chat.corp.example", host: "chat.corp.example", cloud: false },
  locked: true,
  restoreSkipped: "https://other.example",
  excludedAccounts: ["a1"],
  log: "C:\\Users\\me\\AppData\\Local\\sh.dewee.desktop\\logs\\desktop.log",
  pinNotEnforced: false,
};

describe("loadManagedServer", () => {
  it("asks the host for its policy once and keeps its answer", async () => {
    const host = bridge(() => LOCKED);
    expect(await loadManagedServer(host)).toEqual(LOCKED);
    expect(host.commands).toEqual(["auth_managed_server"]);
  });

  it("shows no policy when the host cannot answer, and does not stop the app", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const host = bridge(() => {
        throw new Error("not allowed");
      });
      expect(await loadManagedServer(host)).toBeNull();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("goes on without a policy when the host does not answer in time", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const host = bridge(() => new Promise(() => {}));
      let settled: ManagedServer | null | undefined;
      void loadManagedServer(host).then((value) => {
        settled = value;
      });
      await vi.advanceTimersByTimeAsync(MANAGED_SERVER_WAIT_MS - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBeNull();
      expect(warn).toHaveBeenCalled();
      // An answer just inside the limit is kept.
      const slow = bridge(() => new Promise((resolve) => setTimeout(() => resolve(LOCKED), MANAGED_SERVER_WAIT_MS - 1)));
      const kept = loadManagedServer(slow);
      await vi.advanceTimersByTimeAsync(MANAGED_SERVER_WAIT_MS);
      expect(await kept).toEqual(LOCKED);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shows no policy for an answer that is not one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await loadManagedServer(bridge(() => ({ state: "set", locked: "yes" })))).toBeNull();
      expect(await loadManagedServer(bridge(() => "absent"))).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });
});
