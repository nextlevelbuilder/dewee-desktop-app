import { describe, expect, it, vi } from "vitest";
import { type AppViewNotice, parseAppViewNotice, viewWindowTransport } from "./view-window";

describe("view window notices", () => {
  it("takes well-formed notices only", () => {
    expect(parseAppViewNotice({ generation: 3, kind: "ready" })).toEqual({ generation: 3, kind: "ready", data: undefined });
    expect(parseAppViewNotice({ generation: 3, kind: "message", data: { a: 1 } })).toEqual({
      generation: 3,
      kind: "message",
      data: { a: 1 },
    });
    for (const bad of [
      null,
      [],
      "x",
      { generation: 0, kind: "ready" },
      { generation: 1.5, kind: "ready" },
      { generation: "1", kind: "ready" },
      { generation: 1, kind: "other" },
      { generation: 1 },
    ]) {
      expect(parseAppViewNotice(bad)).toBeNull();
    }
  });

  it("hands the bridge only this mount's messages, as from the proxy", () => {
    const handlers = new Set<(notice: AppViewNotice) => void>();
    const subscribe = (h: (notice: AppViewNotice) => void) => {
      handlers.add(h);
      return () => handlers.delete(h);
    };
    const host = { open: vi.fn(), post: vi.fn(async () => {}), focus: vi.fn(), close: vi.fn(), listen: vi.fn() };
    const transport = viewWindowTransport(host, 4, subscribe);
    const heard: unknown[] = [];
    const stop = transport.listen((data, from) => heard.push([data, from]));
    for (const notice of [
      { generation: 4, kind: "message", data: "a" },
      { generation: 5, kind: "message", data: "b" },
      { generation: 4, kind: "ready" },
    ] as AppViewNotice[]) {
      for (const h of handlers) h(notice);
    }
    expect(heard).toEqual([["a", "proxy"]]);
    transport.post({ x: 1 });
    expect(host.post).toHaveBeenCalledWith(4, { x: 1 });
    stop();
    expect(handlers.size).toBe(0);
  });
});
