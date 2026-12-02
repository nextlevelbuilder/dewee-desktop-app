// @vitest-environment jsdom
import { APP_VIEW_HOST_PLACEHOLDER, fillAppViewProxy, SANDBOX_PROXY_READY, SANDBOX_RESOURCE_READY } from "@dewee/core";
import { afterEach, describe, expect, it, vi } from "vitest";
// The one proxy document every host serves.
import template from "../../../../../../contracts/app-view/proxy.html?raw";

const HOST = "http://localhost:5173";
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
});

/** Runs the proxy's script in a frame of its own, with `parent` standing for the host page. */
function boot() {
  const host = frameWindow();
  const proxy = frameWindow();
  const toHost = vi.spyOn(host, "postMessage").mockImplementation(() => {});
  const script = /<script>([\s\S]*)<\/script>/.exec(fillAppViewProxy(template, HOST))?.[1] ?? "";
  new Function("parent", "window", "document", script)(host, proxy, proxy.document);
  const deliver = (data: unknown, source: Window, origin: string) =>
    proxy.dispatchEvent(new MessageEvent("message", { data, source, origin }));
  const fromHost = (data: unknown, origin = HOST) => deliver(data, host, origin);
  const viewFrame = () => proxy.document.querySelector("iframe");
  const fromView = (data: unknown, source?: Window, origin = "null") =>
    deliver(data, source ?? (viewFrame()?.contentWindow as Window), origin);
  const open = () => fromHost({ session: SESSION, message: { jsonrpc: "2.0", method: SANDBOX_RESOURCE_READY, params: VIEW } });
  const sentToHost = () => toHost.mock.calls.map(([data, target]) => ({ data, target }));
  return { host, proxy, toHost, fromHost, fromView, viewFrame, open, sentToHost };
}

describe("MCP Apps view proxy", () => {
  it("is one document with its host origin filled in, and never reads the referrer or ancestor origins", () => {
    expect(template.split(APP_VIEW_HOST_PLACEHOLDER)).toHaveLength(2);
    const doc = fillAppViewProxy(template, HOST);
    expect(doc).toContain(`const HOST = "${HOST}";`);
    expect(doc).not.toMatch(/document\.referrer|ancestorOrigins|localStorage|sessionStorage|document\.cookie|window\.name/);
    // Nothing loads from anywhere: no external script, style, image or frame source.
    expect(doc).not.toMatch(/\ssrc=|href=|@import|url\(/);
  });

  it("reports ready to the host page's exact origin, and nothing else, once it is listening", () => {
    const { sentToHost, viewFrame } = boot();
    expect(sentToHost()).toEqual([{ data: { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} }, target: HOST }]);
    expect(viewFrame()).toBeNull();
  });

  it("renders the view once, from the host page only, in a scripts-only frame", () => {
    const { proxy, fromHost, open, viewFrame } = boot();
    const resource = { session: SESSION, message: { jsonrpc: "2.0", method: SANDBOX_RESOURCE_READY, params: VIEW } };
    fromHost(resource, "https://evil.example");
    fromHost(resource, "null");
    proxy.dispatchEvent(new MessageEvent("message", { data: resource, source: frameWindow(), origin: HOST }));
    fromHost({ ...resource, session: "short" });
    fromHost({ session: SESSION, message: { jsonrpc: "2.0", method: "ping", params: VIEW } });
    expect(viewFrame()).toBeNull();
    open();
    const view = viewFrame() as HTMLIFrameElement;
    expect(view.getAttribute("sandbox")).toBe("allow-scripts");
    expect(view.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(view.getAttribute("srcdoc")).toBe(VIEW.html);
    expect(view.title).toBe(VIEW.title);
    // A second resource, even with a new session, replaces nothing.
    fromHost({ session: "T".repeat(43), message: { jsonrpc: "2.0", method: SANDBOX_RESOURCE_READY, params: { html: "<p>other</p>" } } });
    expect(proxy.document.querySelectorAll("iframe")).toHaveLength(1);
    expect(viewFrame()?.getAttribute("srcdoc")).toBe(VIEW.html);
  });

  it("passes the host's messages to the view only with this document's session", () => {
    const { fromHost, open, viewFrame } = boot();
    open();
    const toView = vi.spyOn(viewFrame()?.contentWindow as Window, "postMessage").mockImplementation(() => {});
    const reply = { jsonrpc: "2.0", id: 1, result: {} };
    fromHost({ session: "T".repeat(43), message: reply });
    fromHost({ session: SESSION, message: reply }, "https://evil.example");
    expect(toView).not.toHaveBeenCalled();
    fromHost({ session: SESSION, message: reply });
    expect(toView.mock.calls).toEqual([[reply, "*"]]);
  });

  it("relays the view's own messages in its session, and nothing from other windows or origins", () => {
    const { fromView, open, sentToHost, toHost } = boot();
    const init = { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} };
    // Before the view exists, nothing is relayed.
    fromView(init, frameWindow());
    open();
    toHost.mockClear();
    fromView(init, frameWindow());
    fromView(init, undefined, "http://localhost:5173");
    // A view cannot speak the proxy protocol to the host.
    fromView({ jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} });
    fromView({ jsonrpc: "2.0", method: SANDBOX_RESOURCE_READY, params: { html: "" } });
    expect(toHost).not.toHaveBeenCalled();
    fromView(init);
    expect(sentToHost()).toEqual([{ data: { session: SESSION, message: init }, target: HOST }]);
  });

  it("drops the view frame and tells the host when it loads a second document", () => {
    const { fromView, open, sentToHost, toHost, viewFrame } = boot();
    open();
    const view = viewFrame() as HTMLIFrameElement;
    const stale = view.contentWindow as Window;
    // jsdom, like a browser, fires the frame's first load (its srcdoc) when it is attached.
    expect(viewFrame()).toBe(view);
    toHost.mockClear();
    view.dispatchEvent(new Event("load"));
    expect(sentToHost()).toEqual([{ data: { session: SESSION, stopped: "navigated" }, target: HOST }]);
    expect(viewFrame()).toBeNull();
    toHost.mockClear();
    fromView({ jsonrpc: "2.0", id: 1, method: "ping" }, stale);
    expect(toHost).not.toHaveBeenCalled();
  });
});
