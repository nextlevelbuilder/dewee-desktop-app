// @vitest-environment jsdom
import { SANDBOX_PROXY_READY, SANDBOX_RESOURCE_READY } from "@dewee/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BridgeCommonOptions,
  createAppBridge,
  type HostContext,
  MAX_HEIGHT,
  MCP_APPS_PROTOCOL,
  MIN_HEIGHT,
  mintSession,
  VIEW_METHODS,
  type Violation,
} from "./bridge";

const ORIGIN = "http://127.0.0.1:5174";
const SESSION = "S".repeat(43);
const VIEW = { html: "<!doctype html><p>view</p>", title: "Lịch mini-app" };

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
const proxyReady = { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} };

/** A bridge whose proxy has reported ready (unless `ready` is false), with the resource-ready reply cleared. */
function setup(extra: Partial<BridgeCommonOptions> = {}, { ready = true } = {}) {
  const proxy = frameWindow();
  const sent = vi.spyOn(proxy, "postMessage").mockImplementation(() => {});
  const violations: Violation[] = [];
  const bridge = createAppBridge({
    host: window,
    frame: () => proxy,
    origin: ORIGIN,
    view: VIEW,
    mintSession: () => SESSION,
    hostContext: () => context,
    onViolation: (v) => violations.push(v),
    ...extra,
  });
  /** A message as the proxy relays it: from the frame's window, with the sandbox origin. */
  const raw = (data: unknown, source: Window = proxy, origin = ORIGIN) =>
    window.dispatchEvent(new MessageEvent("message", { data, source, origin }));
  /** A view message inside the proxy's envelope. */
  const from = (message: unknown, session = SESSION) => raw({ session, message });
  if (ready) {
    raw(proxyReady);
    sent.mockClear();
  }
  const replies = () => sent.mock.calls.map(([m]) => (m as { message: Record<string, unknown> }).message);
  const handshake = () => {
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { protocolVersion: MCP_APPS_PROTOCOL } });
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  };
  return { proxy, sent, bridge, raw, from, replies, violations, handshake };
}

describe("MCP Apps bridge: binding to one proxy document", () => {
  it("sends the view once, with a fresh session, to the proxy that reports ready, addressed to its exact origin", () => {
    const { raw, sent } = setup({}, { ready: false });
    expect(sent).not.toHaveBeenCalled();
    raw(proxyReady);
    expect(sent).toHaveBeenCalledTimes(1);
    const [envelope, target] = sent.mock.calls[0] as [Record<string, unknown>, string];
    expect(target).toBe(ORIGIN);
    expect(envelope).toEqual({ session: SESSION, message: { jsonrpc: "2.0", method: SANDBOX_RESOURCE_READY, params: VIEW } });
  });

  it("mints 32 random bytes per session, never the same twice", () => {
    const a = mintSession();
    const b = mintSession();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("refuses view messages before the proxy is ready, and messages with any other session", () => {
    const early = setup({}, { ready: false });
    early.from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    expect(early.sent).not.toHaveBeenCalled();
    expect(early.violations).toEqual(["early"]);

    const { from, raw, sent, violations } = setup();
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" }, "T".repeat(43));
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" }, "");
    raw({ jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    raw({ message: { jsonrpc: "2.0", id: 1, method: "ui/initialize" } });
    // Nothing at all goes back to a message without the session: not even an error.
    expect(sent).not.toHaveBeenCalled();
    expect(violations).toEqual(["session", "session", "session", "session"]);
  });

  it("ends the session, telling nothing to anyone, when the frame reports ready a second time", () => {
    const onNavigated = vi.fn();
    const { raw, from, sent, bridge, handshake } = setup({ onNavigated });
    handshake();
    sent.mockClear();
    raw(proxyReady);
    expect(onNavigated).toHaveBeenCalledTimes(1);
    expect(bridge.disposed).toBe(true);
    // The new document gets no view, no session, no reply and no app data.
    from({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect(bridge.notify("ui/notifications/tool-result", { structuredContent: { secret: 1 } })).toBe(false);
    expect(sent).not.toHaveBeenCalled();
  });

  it("ends the session, with nothing sent, when the proxy reports the view frame loaded another document", () => {
    const onNavigated = vi.fn();
    const onSizeChanged = vi.fn();
    const { raw, from, sent, bridge, handshake } = setup({ onNavigated, onSizeChanged });
    handshake();
    sent.mockClear();
    raw({ session: SESSION, stopped: "navigated" });
    expect(onNavigated).toHaveBeenCalledTimes(1);
    from({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 1900 } });
    expect(onSizeChanged).not.toHaveBeenCalled();
    bridge.dispose("closed");
    expect(sent).not.toHaveBeenCalled();
  });

  it("ignores messages from any window other than its own frame", () => {
    const { raw, sent, violations } = setup();
    const other = frameWindow();
    const init = { session: SESSION, message: { jsonrpc: "2.0", id: 1, method: "ui/initialize" } };
    raw(init, other);
    raw(init, window);
    raw(proxyReady, other);
    // A frame nested inside the proxy, such as the view's own, is still not the proxy.
    const nested = document.createElement("iframe");
    frames[0]?.contentDocument?.body.append(nested);
    if (nested.contentWindow) raw(init, nested.contentWindow);
    expect(sent).not.toHaveBeenCalled();
    expect(violations.every((v) => v === "source")).toBe(true);
    expect(violations.length).toBeGreaterThanOrEqual(3);
  });

  it("ignores its own frame unless the message comes from exactly the sandbox origin", () => {
    const { raw, sent, violations } = setup({}, { ready: false });
    for (const origin of ["null", window.location.origin, "http://127.0.0.1:5175", "http://127.0.0.1:5174/", "HTTP://127.0.0.1:5174"]) {
      raw(proxyReady, undefined, origin);
    }
    expect(sent).not.toHaveBeenCalled();
    expect(violations).toEqual(["origin", "origin", "origin", "origin", "origin"]);
  });
});

describe("MCP Apps bridge", () => {
  it("answers the handshake with the pinned protocol, no capabilities and only theme, locale and display mode", () => {
    const { from, sent } = setup();
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    expect(sent).toHaveBeenCalledTimes(1);
    const [envelope, target] = sent.mock.calls[0] as [Record<string, unknown>, string];
    expect(target).toBe(ORIGIN);
    expect(envelope).toEqual({
      session: SESSION,
      message: {
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2026-01-26", hostInfo: { name: "Dewee", version: "1" }, hostCapabilities: {}, hostContext: context },
      },
    });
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
      SANDBOX_RESOURCE_READY,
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
    const { from, bridge, sent, replies, violations } = setup();
    expect(bridge.notify("ui/notifications/tool-result", { structuredContent: {} })).toBe(false);
    // Initialized before the handshake was answered is refused.
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(bridge.initialized).toBe(false);
    expect(violations).toEqual(["early"]);
    from({ jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    expect(bridge.notify("ui/notifications/tool-result", {})).toBe(false);
    from({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(bridge.notify("ui/notifications/tool-result", { structuredContent: { a: 1 } })).toBe(true);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(replies().at(-1)).toEqual({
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
    now = 1000;
    from("not json-rpc");
    from({ jsonrpc: "1.0", id: 1, method: "ui/initialize" });
    now = 2000;
    from({ jsonrpc: "2.0", id: { bad: true }, method: "ping" });
    from({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(500) } });
    from({ jsonrpc: "2.0", id: 2, method: "ping" });
    from({ jsonrpc: "2.0", id: 3, method: "ping" });
    expect(violations).toEqual(["malformed", "malformed", "malformed", "size", "rate"]);
    expect(sent).toHaveBeenCalledTimes(1);
    now = 3000;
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
    from({ jsonrpc: "2.0", id: 3, method: "ping", params: { token: "secret" } }, "wrong");
    expect(onViolation.mock.calls).toEqual([
      ["early", "ui/notifications/initialized"],
      ["unknown-method", "tools/call"],
      ["size", undefined],
      ["session", undefined],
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

describe("MCP Apps bridge over another transport (the desktop view window)", () => {
  function transportSetup() {
    const posted: unknown[] = [];
    let deliver: (data: unknown, from: "proxy" | "source" | "origin") => void = () => {};
    let stopped = false;
    const violations: Violation[] = [];
    const bridge = createAppBridge({
      transport: {
        post: (data) => posted.push(data),
        listen(handler) {
          deliver = handler;
          return () => {
            stopped = true;
          };
        },
      },
      view: VIEW,
      mintSession: () => SESSION,
      hostContext: () => context,
      onViolation: (v) => violations.push(v),
    });
    return {
      bridge,
      posted,
      deliver: (data: unknown, from: "proxy" | "source" | "origin" = "proxy") => deliver(data, from),
      violations,
      stopped: () => stopped,
    };
  }

  it("binds to the proxy that reports ready, and sends through the transport", () => {
    const { posted, deliver } = transportSetup();
    deliver(proxyReady);
    expect(posted).toEqual([{ session: SESSION, message: { jsonrpc: "2.0", method: SANDBOX_RESOURCE_READY, params: VIEW } }]);
  });

  it("refuses what the transport did not take from the proxy itself", () => {
    const { posted, deliver, violations } = transportSetup();
    deliver(proxyReady, "source");
    deliver(proxyReady, "origin");
    expect(posted).toEqual([]);
    expect(violations).toEqual(["source", "origin"]);
  });

  it("stops listening when disposed", () => {
    const { bridge, stopped } = transportSetup();
    bridge.dispose("closed");
    expect(stopped()).toBe(true);
  });
});
