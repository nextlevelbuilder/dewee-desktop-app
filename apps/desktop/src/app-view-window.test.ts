import { describe, expect, it, vi } from "vitest";
import { APP_VIEW_EVENT, createAppViewWindowHost } from "./app-view-window";
import type { HostBridge } from "./desktop-session";

function fakeBridge(answers: Record<string, unknown>) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  let emit: (payload: unknown) => void = () => {};
  const bridge: HostBridge = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push([command, args]);
      return answers[command] as T;
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      expect(event).toBe(APP_VIEW_EVENT);
      emit = (payload) => handler(payload as T);
      return () => {
        emit = () => {};
      };
    },
    channel: vi.fn(),
    invokeBytes: vi.fn(),
  };
  return { bridge, calls, emit: (payload: unknown) => emit(payload) };
}

describe("desktop mini-app view window host", () => {
  it("drives the host's view window commands", async () => {
    const { bridge, calls } = fakeBridge({ app_view_open: 3 });
    const host = createAppViewWindowHost(bridge);
    expect(await host.open("Lịch mini-app")).toBe(3);
    await host.post(3, { session: "s" });
    await host.focus(3);
    await host.close(3);
    expect(calls).toEqual([
      ["app_view_open", { title: "Lịch mini-app" }],
      ["app_view_post", { generation: 3, message: { session: "s" } }],
      ["app_view_focus", { generation: 3 }],
      ["app_view_close", { generation: 3 }],
    ]);
  });

  it("refuses an open the host answered without a mount", async () => {
    for (const answer of [null, 0, 1.5, "3"]) {
      const host = createAppViewWindowHost(fakeBridge({ app_view_open: answer }).bridge);
      await expect(host.open("x")).rejects.toThrow();
    }
  });

  it("passes on well-formed notices only", async () => {
    const { bridge, emit } = fakeBridge({});
    const host = createAppViewWindowHost(bridge);
    const heard: unknown[] = [];
    const stop = await host.listen((notice) => heard.push(notice));
    emit({ generation: 2, kind: "ready" });
    emit({ generation: 2, kind: "bogus" });
    emit("text");
    stop();
    emit({ generation: 2, kind: "closed" });
    expect(heard).toEqual([{ generation: 2, kind: "ready", data: undefined }]);
  });
});
