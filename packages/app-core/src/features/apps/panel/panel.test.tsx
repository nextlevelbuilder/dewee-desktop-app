// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../../runtime";
import { type DockApp, useDock } from "../../../shell/mini-app-dock";
import { MiniAppPanel } from "../../conversation/mini-app-panel";
import { FRAME_SANDBOX } from "./app-frame";

const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };
const WIKI: DockApp = { id: "agentwiki", name: "AgentWiki", mono: "AW", trust: "community", href: "/apps/agentwiki/install" };

function runtimeFor(demo: boolean, platform: Platform = "web") {
  const transport = createFixtureTransport({});
  const runtime: Runtime = {
    platform,
    demo,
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
}: {
  demo?: boolean;
  platform?: Platform;
  app?: DockApp;
  variant?: "panel" | "sheet";
} = {}) {
  useDock.getState().setApps([app]);
  const { runtime, request } = runtimeFor(demo, platform);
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

/** A message from the view's own window, as an opaque-origin sandboxed frame sends it. */
function fromView(el: HTMLIFrameElement, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: el.contentWindow, origin: "null" }));
  });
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

  it("keeps the desktop app frameless until its isolation passes review", async () => {
    show({ platform: "desktop" });
    expect(await screen.findByText("Mini-app panels are off in the desktop app")).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("does not open a catalog app that is not installed", async () => {
    show({ app: WIKI });
    expect(await screen.findByText("AgentWiki can't open here yet")).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("renders a demo app in a scripts-only sandbox under DEMO DATA, with a trusted link after the frame", async () => {
    show();
    const el = await frame();
    expect(el.getAttribute("sandbox")).toBe(FRAME_SANDBOX);
    // Exactly one token: in particular no allow-same-origin, forms, popups or navigation.
    expect(el.getAttribute("sandbox")?.trim().split(/\s+/)).toEqual(["allow-scripts"]);
    expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(el.getAttribute("src")).toBeNull();
    expect(el.getAttribute("srcdoc")).toContain("default-src 'none'");
    expect(screen.getByText("DEMO DATA")).toBeTruthy();
    const about = screen.getByRole("link", { name: "About this app" });
    expect(about.getAttribute("href")).toBe("/apps/lich");
    expect(el.compareDocumentPosition(about) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("sends the sample data only after the view's handshake, and keeps it out of the markup", async () => {
    show();
    const el = await frame();
    const sent = vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
    fromView(el, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    expect(sent.mock.calls.map(([m]) => (m as { id?: unknown }).id)).toEqual([1]);
    fromView(el, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const result = sent.mock.calls.at(-1)?.[0] as {
      method: string;
      params: { content: { type: string }[]; structuredContent: { title: string; marker: string } };
    };
    expect(result.method).toBe("ui/notifications/tool-result");
    // A CallToolResult: a text fallback plus the structured sample.
    expect(result.params.content.map((c) => c.type)).toEqual(["text"]);
    expect(result.params.structuredContent).toMatchObject({ title: "Lịch", marker: "DEMO DATA" });
    expect(el.getAttribute("srcdoc")).not.toContain("Lịch");
  });

  it("gives the view no route to the server, the runtime or native code", async () => {
    const { request, runtime } = show();
    const el = await frame();
    const sent = vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
    fromView(el, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView(el, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const calls = [
      ["tools/call", { name: "orders.refund" }],
      ["resources/read", { uri: "ui://x" }],
      ["ui/open-link", { url: "https://example.com" }],
      ["invoke", { cmd: "plugin:shell|execute" }],
    ] as const;
    for (const [i, [method, params]] of calls.entries()) fromView(el, { jsonrpc: "2.0", id: 50 + i, method, params });
    const errors = sent.mock.calls.map(([m]) => m as { id?: unknown; error?: { code: number } }).filter((m) => m.error);
    expect(errors.map((m) => m.id)).toEqual([50, 51, 52, 53]);
    expect(errors.every((m) => m.error?.code === -32601)).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(runtime.openExternal).not.toHaveBeenCalled();
  });

  it("ignores a message that claims to be the view from another window or origin", async () => {
    show();
    const el = await frame();
    const sent = vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { jsonrpc: "2.0", id: 1, method: "ui/initialize" }, source: window, origin: "null" }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { jsonrpc: "2.0", id: 1, method: "ui/initialize" },
          source: el.contentWindow,
          origin: window.location.origin,
        }),
      );
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it("closing the panel ends the session: teardown, no listener, no late replies", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = show();
    const el = await frame();
    const view = el.contentWindow as Window;
    const sent = vi.spyOn(view, "postMessage").mockImplementation(() => {});
    fromView(el, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView(el, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const listener = add.mock.calls.filter(([type]) => type === "message").at(-1)?.[1];
    unmount();
    expect(sent.mock.calls.at(-1)?.[0]).toMatchObject({ method: "ui/resource-teardown", params: { reason: "closed" } });
    expect(remove).toHaveBeenCalledWith("message", listener);
    const count = sent.mock.calls.length;
    window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", id: 2, method: "ping" }, source: view, origin: "null" }));
    expect(sent.mock.calls.length).toBe(count);
    add.mockRestore();
    remove.mockRestore();
  });

  it("closes a view that navigates itself away, and reopens it in a fresh session", async () => {
    show();
    const el = await frame();
    const sent = vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
    fireEvent.load(el);
    fromView(el, { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView(el, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(screen.getByTitle("Lịch mini-app")).toBe(el);
    const count = sent.mock.calls.length;
    fireEvent.load(el);
    expect(await screen.findByText("Lịch stopped")).toBeTruthy();
    // The document that replaced the view is told nothing, not even why it was closed.
    expect(sent.mock.calls.length).toBe(count);
    expect(document.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    expect(await frame()).not.toBe(el);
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
});
