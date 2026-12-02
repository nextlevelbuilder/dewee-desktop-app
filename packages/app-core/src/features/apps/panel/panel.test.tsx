// @vitest-environment jsdom
import {
  APP_VIEW_CSP,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  memoryStorage,
  SANDBOX_PROXY_READY,
  SANDBOX_RESOURCE_READY,
} from "@dewee/core";
import { Dialog } from "@dewee/ui";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../../runtime";
import { type DockApp, useDock } from "../../../shell/mini-app-dock";
import { MiniAppPanel } from "../../conversation/mini-app-panel";
import { PROXY_FRAME_SANDBOX, withHostPolicy } from "./app-frame";

/** Where the host serves the view proxy in these tests. */
const VIEW_ORIGIN = "http://127.0.0.1:5174";

const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };
const WIKI: DockApp = { id: "agentwiki", name: "AgentWiki", mono: "AW", trust: "community", href: "/apps/agentwiki/install" };

/** `appViewOrigin` null leaves it unset, as a host that serves no view proxy does. */
function runtimeFor(demo: boolean, platform: Platform = "web", appViewOrigin: string | null = VIEW_ORIGIN) {
  const transport = createFixtureTransport({});
  const runtime: Runtime = {
    platform,
    demo,
    appViewOrigin: appViewOrigin ?? undefined,
    transport,
    capabilities: createCapabilities(demo ? DEMO_CAPABILITIES : {}),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: vi.fn(),
  };
  return { runtime, request: vi.spyOn(transport, "request") };
}

function show({
  demo = true,
  platform = "web",
  app = LICH,
  variant = "panel",
  appViewOrigin = VIEW_ORIGIN,
}: {
  demo?: boolean;
  platform?: Platform;
  app?: DockApp;
  variant?: "panel" | "sheet";
  appViewOrigin?: string | null;
} = {}) {
  useDock.getState().setApps([app]);
  const { runtime, request } = runtimeFor(demo, platform, appViewOrigin);
  const onClose = vi.fn();
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <MiniAppPanel appId={app.id} onClose={onClose} variant={variant} />
      </MemoryRouter>
    </RuntimeProvider>,
  );
  return { ...view, runtime, request, onClose };
}

async function frame() {
  return (await screen.findByTitle("Lịch mini-app")) as HTMLIFrameElement;
}

/** A message from the proxy frame's window, as the sandbox origin sends it. */
function fromProxy(el: HTMLIFrameElement, data: unknown, origin = VIEW_ORIGIN) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: el.contentWindow, origin }));
  });
}

/**
 * Plays the proxy: reports ready, takes the session the host sends with the view, and
 * relays view messages in it. `sent` records everything the host posts to the frame.
 */
function proxy(el: HTMLIFrameElement) {
  const sent = vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
  fromProxy(el, { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} });
  const [resource, target] = (sent.mock.calls[0] ?? []) as [{ session: string; message: Record<string, unknown> }, string];
  const fromView = (message: unknown) => fromProxy(el, { session: resource.session, message });
  const toView = () => sent.mock.calls.slice(1).map(([m]) => (m as { message: Record<string, unknown> }).message);
  return { sent, resource, target, fromView, toView };
}

afterEach(() => {
  cleanup();
  useDock.getState().setApps([]);
});

describe("mini-app panel host", () => {
  it("opens nothing in a stable build: the server lists no apps, so the honest notice shows", async () => {
    show({ demo: false });
    expect(await screen.findByText("Lịch can't open here yet")).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
  });

  it.each([
    ["web, no sandbox origin", "web", null],
    ["desktop, no sandbox origin", "desktop", null],
    ["the app's own origin as the sandbox", "web", window.location.origin],
    ["an origin that is not exact", "web", `${VIEW_ORIGIN}/view`],
  ] as const)("keeps views off, with a frameless notice, for %s", async (_, platform, appViewOrigin) => {
    const { request } = show({ platform, appViewOrigin });
    expect(await screen.findByText("Mini-app panels are off here")).toBeTruthy();
    expect(screen.getByRole("link", { name: "About this app" }).getAttribute("href")).toBe("/apps/lich");
    expect(document.querySelector("iframe")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("opens views on any platform whose host supplies a sandbox origin", async () => {
    show({ platform: "desktop", appViewOrigin: "http://dewee-app.localhost" });
    expect((await frame()).getAttribute("src")).toBe("http://dewee-app.localhost/");
  });

  it("does not open a catalog app that is not installed, and says why", async () => {
    show({ app: WIKI });
    expect(await screen.findByText("AgentWiki isn't available here")).toBeTruthy();
    expect(screen.getByText("It isn't installed in this workspace. Install it from its page, then open it again.")).toBeTruthy();
    expect(screen.queryByText(/switched off in this build/)).toBeNull();
    expect(screen.getByRole("link", { name: "About this app" }).getAttribute("href")).toBe("/apps/agentwiki");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("renders a demo app through the sandbox proxy under DEMO DATA, with a trusted link after the frame", async () => {
    show();
    const el = await frame();
    expect(el.getAttribute("sandbox")).toBe(PROXY_FRAME_SANDBOX);
    // The proxy keeps its own (sandbox) origin, and gets no forms, popups or navigation.
    expect(el.getAttribute("sandbox")?.trim().split(/\s+/).sort()).toEqual(["allow-same-origin", "allow-scripts"]);
    expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(el.getAttribute("src")).toBe(`${VIEW_ORIGIN}/`);
    expect(el.getAttribute("srcdoc")).toBeNull();
    // The view goes to the proxy, by exact origin, with the view policy as its first element.
    const { resource, target } = proxy(el);
    expect(target).toBe(VIEW_ORIGIN);
    expect(resource.message.method).toBe(SANDBOX_RESOURCE_READY);
    const params = resource.message.params as { html: string; title: string };
    expect(params.title).toBe("Lịch mini-app");
    expect(params.html.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${APP_VIEW_CSP}">`)).toBe(true);
    expect(resource.session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(screen.getByText("DEMO DATA")).toBeTruthy();
    const about = screen.getByRole("link", { name: "About this app" });
    expect(about.getAttribute("href")).toBe("/apps/lich");
    expect(el.compareDocumentPosition(about) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("sends the sample data only after the view's handshake, and keeps it out of the markup", async () => {
    show();
    const el = await frame();
    const { fromView, toView, resource } = proxy(el);
    fromView({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    expect(toView().map((m) => m.id)).toEqual([1]);
    fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const result = toView().at(-1) as unknown as {
      method: string;
      params: { content: { type: string }[]; structuredContent: { title: string; marker: string } };
    };
    expect(result.method).toBe("ui/notifications/tool-result");
    // A CallToolResult: a text fallback plus the structured sample.
    expect(result.params.content.map((c) => c.type)).toEqual(["text"]);
    expect(result.params.structuredContent).toMatchObject({ title: "Lịch", marker: "DEMO DATA" });
    expect(JSON.stringify(resource)).not.toContain("DEMO DATA");
  });

  it("gives the view no route to the server, the runtime or native code", async () => {
    const { request, runtime } = show();
    const el = await frame();
    const { fromView, toView } = proxy(el);
    fromView({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const calls = [
      ["tools/call", { name: "orders.refund" }],
      ["resources/read", { uri: "ui://x" }],
      ["ui/open-link", { url: "https://example.com" }],
      ["invoke", { cmd: "plugin:shell|execute" }],
    ] as const;
    for (const [i, [method, params]] of calls.entries()) fromView({ jsonrpc: "2.0", id: 50 + i, method, params });
    const errors = toView()
      .map((m) => m as { id?: unknown; error?: { code: number } })
      .filter((m) => m.error);
    expect(errors.map((m) => m.id)).toEqual([50, 51, 52, 53]);
    expect(errors.every((m) => m.error?.code === -32601)).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(runtime.openExternal).not.toHaveBeenCalled();
  });

  it("ignores a message that claims to be the proxy from another window or origin, or the view without its session", async () => {
    show();
    const el = await frame();
    const sent = vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
    const ready = { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} };
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: ready, source: window, origin: VIEW_ORIGIN }));
    });
    // The view's own opaque origin, and the app's, are not the sandbox origin.
    fromProxy(el, ready, "null");
    fromProxy(el, ready, window.location.origin);
    expect(sent).not.toHaveBeenCalled();
    fromProxy(el, ready);
    expect(sent).toHaveBeenCalledTimes(1);
    fromProxy(el, { jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    fromProxy(el, { session: "x".repeat(43), message: { jsonrpc: "2.0", id: 1, method: "ui/initialize" } });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("closing the panel ends the session: teardown, no listener, no late replies", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = show();
    const el = await frame();
    const view = el.contentWindow as Window;
    const { sent, fromView, toView, resource } = proxy(el);
    fromView({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const listener = add.mock.calls.filter(([type]) => type === "message").at(-1)?.[1];
    unmount();
    expect(toView().at(-1)).toMatchObject({ method: "ui/resource-teardown", params: { reason: "closed" } });
    expect(remove).toHaveBeenCalledWith("message", listener);
    const count = sent.mock.calls.length;
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { session: resource.session, message: { jsonrpc: "2.0", id: 2, method: "ping" } },
        source: view,
        origin: VIEW_ORIGIN,
      }),
    );
    expect(sent.mock.calls.length).toBe(count);
    add.mockRestore();
    remove.mockRestore();
  });

  it.each([
    ["the proxy frame loads a second document", (el: HTMLIFrameElement) => fireEvent.load(el)],
    [
      "the frame reports ready a second time",
      (el: HTMLIFrameElement) => fromProxy(el, { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} }),
    ],
    [
      "the proxy reports the view frame loaded another document",
      (el: HTMLIFrameElement, session: string) => fromProxy(el, { session, stopped: "navigated" }),
    ],
  ])("closes the view when %s, tells that document nothing, and reopens in a fresh session", async (_, navigate) => {
    show();
    const el = await frame();
    fireEvent.load(el);
    const { sent, fromView, resource } = proxy(el);
    fromView({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(screen.getByTitle("Lịch mini-app")).toBe(el);
    const count = sent.mock.calls.length;
    navigate(el, resource.session);
    expect(await screen.findByText("Lịch stopped")).toBeTruthy();
    // The document that replaced the proxy or the view is told nothing, not even why it was closed.
    expect(sent.mock.calls.length).toBe(count);
    expect(document.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    const reopened = await frame();
    expect(reopened).not.toBe(el);
    // The fresh session has a session value of its own.
    expect(proxy(reopened).resource.session).not.toBe(resource.session);
  });

  it("ends the session when the app leaves the dock", async () => {
    const remove = vi.spyOn(window, "removeEventListener");
    show();
    await frame();
    act(() => useDock.getState().setApps([]));
    expect(document.querySelector("iframe")).toBeNull();
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
    remove.mockRestore();
  });

  it("switching to another app ends the first session and starts a fresh one", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const notes: DockApp = { id: "ghi-chu", name: "Ghi chú", mono: "GHI", trust: "official", href: "/apps/ghi-chu" };
    const { rerender, runtime } = show();
    useDock.getState().setApps([LICH, notes]);
    const first = await frame();
    const firstListener = add.mock.calls.filter(([type]) => type === "message").at(-1)?.[1];
    rerender(
      <RuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <MiniAppPanel appId="ghi-chu" onClose={() => {}} variant="panel" />
        </MemoryRouter>
      </RuntimeProvider>,
    );
    const second = await screen.findByTitle("Ghi chú mini-app");
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(remove).toHaveBeenCalledWith("message", firstListener);
    add.mockRestore();
    remove.mockRestore();
  });

  it.each(["panel", "sheet"] as const)(
    "%s: Escape anywhere in the panel's own controls closes it, and Close names the key",
    async (variant) => {
      const { onClose } = show({ variant });
      await frame();
      // The sheet's backdrop is a second, pointer-only close control; the header button is the one with the shortcut.
      const close = screen
        .getAllByRole("button", { name: "Close app (Esc)" })
        .find((b) => b.hasAttribute("aria-keyshortcuts")) as HTMLElement;
      expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
      const about = screen.getByRole("link", { name: "About this app" });
      act(() => about.focus());
      fireEvent.keyDown(about, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      act(() => close.focus());
      fireEvent.keyDown(close, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(2);
    },
  );

  it("leaves Escape to a control inside the panel that handles it first", async () => {
    const { onClose } = show();
    await frame();
    const about = screen.getByRole("link", { name: "About this app" });
    about.addEventListener("keydown", (e) => e.preventDefault());
    fireEvent.keyDown(about, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores Escape while an input method is composing", async () => {
    const { onClose } = show();
    await frame();
    const close = screen.getByRole("button", { name: "Close app (Esc)" });
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("an app missing from the dock says it isn't available here, with Close", async () => {
    useDock.getState().setApps([]);
    const { runtime } = runtimeFor(true);
    const onClose = vi.fn();
    render(
      <RuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <MiniAppPanel appId="lich" onClose={onClose} />
        </MemoryRouter>
      </RuntimeProvider>,
    );
    const aside = screen.getByRole("complementary", { name: "This app isn't available here" });
    expect(within(aside).getByText("It isn't in your dock for this workspace. Pin it from Apps, then open it again.")).toBeTruthy();
    expect(aside.textContent).not.toContain("lich");
    fireEvent.click(within(aside).getByRole("button", { name: "Close app (Esc)" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps Tab inside the narrow-window sheet around the frame, and labels the frame", async () => {
    show({ variant: "sheet" });
    const sheet = screen.getByRole("dialog", { name: "Lịch" });
    const el = await frame();
    expect(sheet.contains(el)).toBe(true);
    const about = within(sheet).getByRole("link", { name: "About this app" });
    const close = within(sheet).getByRole("button", { name: "Close app (Esc)" });
    act(() => about.focus());
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(about);
  });

  it("leaves Tab to a dialog opened above the sheet", async () => {
    useDock.getState().setApps([LICH]);
    const { runtime } = runtimeFor(true);
    render(
      <RuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <MiniAppPanel appId="lich" onClose={() => {}} variant="sheet" />
          <Dialog open onClose={() => {}} title="Confirm">
            <button type="button">First</button>
            <button type="button">Second</button>
          </Dialog>
        </MemoryRouter>
      </RuntimeProvider>,
    );
    await frame();
    const dialog = screen.getByRole("dialog", { name: "Confirm" });
    const first = within(dialog).getByRole("button", { name: "First" });
    const second = within(dialog).getByRole("button", { name: "Second" });
    act(() => second.focus());
    fireEvent.keyDown(second, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(second);
  });
});

/** Opens the panel from a button on the page, the way the room's apps button does. */
function Opener({ variant, keepOpener = true }: { variant: "panel" | "sheet"; keepOpener?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="cv-room">
      {(keepOpener || !open) && (
        <button type="button" onClick={() => setOpen(true)}>
          Apps
        </button>
      )}
      <section className="cv-main">
        <div className="cv-head">
          <h1 tabIndex={-1}>Room</h1>
        </div>
        <textarea aria-label="Message" />
        <button type="button" onClick={() => setOpen(false)}>
          Hide app
        </button>
      </section>
      {open && <MiniAppPanel appId="lich" onClose={() => setOpen(false)} variant={variant} />}
    </div>
  );
}

function showOpener(variant: "panel" | "sheet", keepOpener?: boolean) {
  useDock.getState().setApps([LICH]);
  const { runtime } = runtimeFor(true);
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <Opener variant={variant} keepOpener={keepOpener} />
      </MemoryRouter>
    </RuntimeProvider>,
  );
  const opener = screen.getByRole("button", { name: "Apps" });
  act(() => opener.focus());
  fireEvent.click(opener);
  return opener;
}

const headerClose = () =>
  screen.getAllByRole("button", { name: "Close app (Esc)" }).find((b) => b.hasAttribute("aria-keyshortcuts")) as HTMLElement;

describe("focus around the mini-app panel", () => {
  it.each(["panel", "sheet"] as const)("%s: closing returns focus to the control that opened it", async (variant) => {
    const opener = showOpener(variant);
    await frame();
    const close = headerClose();
    act(() => close.focus());
    fireEvent.click(close);
    expect(screen.queryByTitle("Lịch mini-app")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("panel: when the opener is gone, focus goes to the composer", async () => {
    const opener = showOpener("panel", false);
    await frame();
    expect(opener.isConnected).toBe(false);
    const close = headerClose();
    act(() => close.focus());
    fireEvent.keyDown(close, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("sheet: when the opener is gone, focus goes to the room header, never the composer (it would raise a touch keyboard)", async () => {
    const opener = showOpener("sheet", false);
    await frame();
    expect(opener.isConnected).toBe(false);
    const close = headerClose();
    act(() => close.focus());
    fireEvent.keyDown(close, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Room" }));
  });

  it("does not move focus the user already put elsewhere when the panel closes", async () => {
    showOpener("panel");
    await frame();
    const composer = screen.getByRole("textbox", { name: "Message" });
    act(() => composer.focus());
    // Closed from outside (a route change, the dock): focus stays where the user put it.
    fireEvent.click(screen.getByRole("button", { name: "Hide app" }));
    expect(screen.queryByTitle("Lịch mini-app")).toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("Reopen after a stop moves focus to the panel's Close button, not the page", async () => {
    show();
    const el = await frame();
    fireEvent.load(el);
    fireEvent.load(el);
    const reopen = await screen.findByRole("button", { name: "Reopen" });
    act(() => reopen.focus());
    fireEvent.click(reopen);
    await frame();
    expect(document.activeElement).toBe(headerClose());
  });
});

describe("refused view messages", () => {
  it("are tallied by kind and method name only, and reported once when the session ends", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const { unmount } = show();
    const el = await frame();
    const { fromView } = proxy(el);
    fromView({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { secret: "s3cr3t-token" } });
    fromView({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { secret: "s3cr3t-token" } });
    fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: { secret: "s3cr3t-token" } });
    fromView({ jsonrpc: "2.0", method: "x", params: { blob: new Blob(["s3cr3t-token"]) } });
    expect(debug).not.toHaveBeenCalled();
    unmount();
    expect(debug).toHaveBeenCalledTimes(1);
    const [, counts] = debug.mock.calls[0] as [string, Record<string, number>];
    expect(counts).toEqual({ "unknown-method:tools/call": 2, "early:ui/notifications/initialized": 1, malformed: 1 });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("s3cr3t");
    debug.mockRestore();
  });
});

describe("view content policy in the document", () => {
  it("comes first, replaces the view's doctype, and leaves the view's own policy to narrow it", () => {
    const view = '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'none\'"></head></html>';
    const doc = new DOMParser().parseFromString(withHostPolicy(view), "text/html");
    const policies = [...doc.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')].map((m) => m.getAttribute("content"));
    expect(policies).toEqual([APP_VIEW_CSP, "script-src 'none'"]);
    expect(withHostPolicy(view).match(/<!doctype/gi)).toHaveLength(1);
  });
});
