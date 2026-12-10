import { describe, expect, it } from "vitest";
import { createUpdaterHost, UPDATE_EVENT } from "./updater";

function bridge(install: () => Promise<unknown> = async () => undefined) {
  const calls: string[] = [];
  let emit: ((payload: unknown) => void) | null = null;
  return {
    calls,
    emit: (payload: unknown) => emit?.(payload),
    async invoke<T>(command: string) {
      calls.push(command);
      if (command === "update_install") return (await install()) as T;
      return (command === "update_view" ? { currentVersion: "1.2.0", phase: "idle" } : undefined) as T;
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(UPDATE_EVENT);
      emit = handler as (payload: unknown) => void;
      return () => {};
    },
  };
}

describe("the host's in-app updates", () => {
  it("follows the host's view and ignores what it cannot read", async () => {
    const host = bridge();
    const updater = await createUpdaterHost(host);
    expect(updater.view()).toEqual({ currentVersion: "1.2.0", phase: "idle" });
    let seen = 0;
    updater.subscribe(() => seen++);
    host.emit({ currentVersion: "1.2.0", phase: "ready", version: "1.3.0" });
    host.emit({ currentVersion: "1.2.0", phase: "ready", version: "1.3.0" });
    host.emit({ phase: "bogus" });
    expect(seen).toBe(1);
    expect(updater.view()).toMatchObject({ phase: "ready", version: "1.3.0" });
    updater.check();
    expect(host.calls).toContain("update_check");
  });

  it("tells a refusal over unsent work from a failure", async () => {
    expect(await (await createUpdaterHost(bridge())).install()).toBe("restarting");
    const held = await createUpdaterHost(bridge(() => Promise.reject("unsent-work")));
    expect(await held.install()).toBe("unsent-work");
    const broken = await createUpdaterHost(bridge(() => Promise.reject("The update could not be installed.")));
    await expect(broken.install()).rejects.toBe("The update could not be installed.");
  });
});
