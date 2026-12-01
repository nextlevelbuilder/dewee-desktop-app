// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BridgeOptions,
  createAppBridge,
  type HostContext,
  MAX_HEIGHT,
  MCP_APPS_PROTOCOL,
  MIN_HEIGHT,
  VIEW_METHODS,
  type Violation,
} from "./bridge";

const frames: HTMLIFrameElement[] = [];
function frameWindow(): Window {
  const el = document.createElement("iframe");
  document.body.append(el);
  frames.push(el);
  return el.contentWindow as Window;
}

afterEach(() => {
  for (const f of frames.splice(0)) f.remove();
  vi.useRealTimers();
});

const context: HostContext = { theme: "dark", locale: "vi", displayMode: "inline", availableDisplayModes: ["inline"] };

function setup(extra: Partial<BridgeOptions> = {}) {
  const view = frameWindow();
  const sent = vi.spyOn(view, "postMessage").mockImplementation(() => {});
  const violations: Violation[] = [];
  const bridge = createAppBridge({
    host: window,
    frame: () => view,
    hostContext: () => context,
    onViolation: (v) => violations.push(v),
    ...extra,
  });
  const from = (data: unknown, source: Window = view, origin = "null") =>
    window.dispatchEvent(new MessageEvent("message", { data, source, origin }));
  const replies = () => sent.mock.calls.map(([m]) => m as Record<string, unknown>);
  const handshake = () => {
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { protocolVersion: MCP_APPS_PROTOCOL } });
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  };
  return { view, sent, bridge, from, replies, violations, handshake };
}

describe("MCP Apps bridge", () => {
  it("answers the handshake with the pinned protocol, no capabilities and only theme, locale and display mode", () => {
    const { from, sent } = setup();
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    expect(sent).toHaveBeenCalledTimes(1);
    const [message, target] = sent.mock.calls[0] as [Record<string, unknown>, string];
    // An opaque-origin frame cannot be addressed by origin; the reply goes to its own window only.
    expect(target).toBe("*");
    expect(message).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2026-01-26", hostInfo: { name: "Dewee", version: "1" }, hostCapabilities: {}, hostContext: context },
    });
  });

  it("ignores messages from any window other than its own frame", () => {
    const { from, sent, violations } = setup();
    const other = frameWindow();
    const init = { jsonrpc: "2.0", id: 1, method: "ui/initialize" };
    from(init, other);
    from(init, window);
    // A frame nested inside the view is still not the view.
    const nested = document.createElement("iframe");
    frames[0]?.contentDocument?.body.append(nested);
    if (nested.contentWindow) from(init, nested.contentWindow);
    expect(sent).not.toHaveBeenCalled();
    expect(violations.every((v) => v === "source")).toBe(true);
    expect(violations.length).toBeGreaterThanOrEqual(2);
  });

  it("ignores its own frame when the message does not come from an opaque origin", () => {
    const { from, sent, violations } = setup();
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" }, undefined, "https://evil.example");
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" }, undefined, window.location.origin);
    expect(sent).not.toHaveBeenCalled();
    expect(violations).toEqual(["origin", "origin"]);
  });

  it("reaches nothing outside its allowlist: tools, resources, links and native calls are not found", () => {
    expect([...VIEW_METHODS].sort()).toEqual(
      ["ping", "ui/initialize", "ui/notifications/initialized", "ui/notifications/size-changed"].sort(),
    );
    const { from, replies, handshake, violations } = setup();
    handshake();
    const methods = [
      "tools/call",
      "resources/read",
      "ui/open-link",
      "ui/message",
      "ui/update-model-context",
      "invoke",
      "plugin:shell|execute",
      "__proto__",
    ];
    for (const [i, method] of methods.entries()) from({ jsonrpc: "2.0", id: 100 + i, method, params: { cmd: "x" } });
    const errors = replies().filter((m) => typeof m.id === "number" && (m.id as number) >= 100);
    expect(errors).toHaveLength(methods.length);
    for (const e of errors) expect(e.error).toEqual({ code: -32601, message: "Method not found" });
    // An unknown notification gets no reply at all.
    const before = replies().length;
    from({ jsonrpc: "2.0", method: "notifications/message", params: {} });
    expect(replies()).toHaveLength(before);
    expect(violations.filter((v) => v === "unknown-method")).toHaveLength(methods.length + 1);
  });

  it("sends nothing to the view before it reports it is initialized", () => {
    const { from, bridge, sent, violations } = setup();
    expect(bridge.notify("ui/notifications/tool-result", { structuredContent: {} })).toBe(false);
    // Initialized before the handshake was answered is refused.
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(bridge.initialized).toBe(false);
    expect(violations).toEqual(["early"]);
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    expect(bridge.notify("ui/notifications/tool-result", {})).toBe(false);
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(bridge.notify("ui/notifications/tool-result", { structuredContent: { a: 1 } })).toBe(true);
    expect(sent.mock.calls.at(-1)?.[0]).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { a: 1 } },
    });
  });

  it("calls back once when the view is ready, and answers ping", () => {
    const onInitialized = vi.fn();
    const { from, handshake, replies } = setup({ onInitialized });
    handshake();
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(onInitialized).toHaveBeenCalledTimes(1);
    from({ jsonrpc: "2.0", id: "p", method: "ping" });
    expect(replies().at(-1)).toEqual({ jsonrpc: "2.0", id: "p", result: {} });
  });

  it("clamps a reported height and refuses one that is not a number", () => {
    const onSizeChanged = vi.fn();
    const { from, violations } = setup({ onSizeChanged });
    const size = (height: unknown) => from({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 10, height } });
    size(10);
    size(1e9);
    size(321.6);
    size("400");
    size(Number.NaN);
    expect(onSizeChanged.mock.calls.map(([h]) => h)).toEqual([MIN_HEIGHT, MAX_HEIGHT, 322]);
    expect(violations).toEqual(["malformed", "malformed"]);
  });

  it("refuses malformed, oversized and flooding messages", () => {
    let now = 0;
    const { from, sent, violations } = setup({ maxMessageChars: 200, maxPerSecond: 3, now: () => now });
    from("not json-rpc");
    from({ jsonrpc: "1.0", id: 1, method: "ui/initialize" });
    now = 1000;
    from({ jsonrpc: "2.0", id: { bad: true }, method: "ping" });
    from({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(500) } });
    from({ jsonrpc: "2.0", id: 2, method: "ping" });
    from({ jsonrpc: "2.0", id: 3, method: "ping" });
    expect(violations).toEqual(["malformed", "malformed", "malformed", "size", "rate"]);
    expect(sent).toHaveBeenCalledTimes(1);
    now = 2000;
    from({ jsonrpc: "2.0", id: 4, method: "ping" });
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("checks size without serialising: long strings and binary buffers are too big, non-plain values malformed", () => {
    const stringify = vi.spyOn(JSON, "stringify");
    const { from, sent, violations } = setup({ maxMessageChars: 1000 });
    const ping = (params: unknown) => from({ jsonrpc: "2.0", id: 1, method: "ping", params });
    ping({ text: "x".repeat(5_000_000) });
    ping({ buf: new ArrayBuffer(10_000_000) });
    ping({ bytes: new Uint8Array(2000) });
    ping({ blob: new Blob(["x"]) });
    ping({ when: new Date() });
    ping({ map: new Map() });
    ping({ list: Array.from({ length: 10_000 }, () => 0) });
    ping({ empties: new Array(5_000_000).fill("") });
    ping({ objects: Array.from({ length: 5000 }, () => ({})) });
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) deep = { deep };
    ping(deep);
    expect(violations).toEqual(["size", "size", "size", "malformed", "malformed", "malformed", "size", "size", "size", "malformed"]);
    expect(sent).not.toHaveBeenCalled();
    expect(stringify).not.toHaveBeenCalled();
    ping({ small: new Uint8Array(16), note: "ok", n: 1, nested: [{ a: null }] });
    expect(sent).toHaveBeenCalledTimes(1);
    stringify.mockRestore();
  });

  it("names the refused method, and nothing from its payload, to the diagnostics callback", () => {
    const onViolation = vi.fn();
    const { from } = setup({ onViolation });
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: { token: "secret" } });
    from({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { token: "secret" } });
    from({ jsonrpc: "2.0", id: 2, method: "ping", params: { pad: "x".repeat(70_000) } });
    expect(onViolation.mock.calls).toEqual([
      ["early", "ui/notifications/initialized"],
      ["unknown-method", "tools/call"],
      ["size", undefined],
    ]);
  });

  it("ends the session on dispose: tells the view why, stops listening and cancels its timer", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const remove = vi.spyOn(window, "removeEventListener");
    const { from, bridge, replies, handshake } = setup({ onTimeout, initTimeoutMs: 1000 });
    handshake();
    bridge.dispose("closed");
    expect(replies().at(-1)).toEqual({ jsonrpc: "2.0", id: "teardown", method: "ui/resource-teardown", params: { reason: "closed" } });
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
    const count = replies().length;
    from({ jsonrpc: "2.0", id: 9, method: "ping" });
    expect(replies()).toHaveLength(count);
    expect(bridge.notify("ui/notifications/tool-result", {})).toBe(false);
    bridge.dispose("again");
    expect(replies()).toHaveLength(count);
    vi.advanceTimersByTime(5000);
    expect(onTimeout).not.toHaveBeenCalled();
    remove.mockRestore();
  });

  it("does not send teardown to a view that never initialized, and reports a stalled handshake", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const { bridge, sent } = setup({ onTimeout, initTimeoutMs: 1000 });
    vi.advanceTimersByTime(1000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    bridge.dispose("timeout");
    expect(sent).not.toHaveBeenCalled();
  });
});
