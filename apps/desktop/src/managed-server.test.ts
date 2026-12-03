import { describe, expect, it, vi } from "vitest";
import type { HostBridge } from "./desktop-session";
import { loadManagedServer } from "./managed-server";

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
  };
}

const LOCKED = {
  state: "set",
  server: { origin: "https://chat.corp.example", host: "chat.corp.example", cloud: false },
  locked: true,
  restoreSkipped: "https://other.example",
  excludedAccounts: ["a1"],
  log: "C:\\Users\\me\\AppData\\Local\\sh.dewee.desktop\\logs\\desktop.log",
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
