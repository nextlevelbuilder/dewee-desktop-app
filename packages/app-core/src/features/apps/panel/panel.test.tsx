// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { Dialog } from "@dewee/ui";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../../runtime";
import { type DockApp, useDock } from "../../../shell/mini-app-dock";
import { MiniAppPanel } from "../../conversation/mini-app-panel";
import { FRAME_SANDBOX, HOST_CSP, withHostPolicy } from "./app-frame";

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

  it("does not open a catalog app that is not installed, and says why", async () => {
    show({ app: WIKI });
    expect(await screen.findByText("AgentWiki isn't available here")).toBeTruthy();
    expect(screen.getByText("It isn't installed in this workspace. Install it from its page, then open it again.")).toBeTruthy();
    expect(screen.queryByText(/switched off in this build/)).toBeNull();
    expect(screen.getByRole("link", { name: "About this app" }).getAttribute("href")).toBe("/apps/agentwiki");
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
    // The host's policy is the document's first element, ahead of anything the view wrote.
    expect(el.getAttribute("srcdoc")?.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${HOST_CSP}">`)).toBe(
      true,
    );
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
    vi.spyOn(el.contentWindow as Window, "postMessage").mockImplementation(() => {});
    fromView(el, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { secret: "s3cr3t-token" } });
    fromView(el, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { secret: "s3cr3t-token" } });
    fromView(el, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: { secret: "s3cr3t-token" } });
    fromView(el, { jsonrpc: "2.0", method: "x", params: { blob: new Blob(["s3cr3t-token"]) } });
    expect(debug).not.toHaveBeenCalled();
    unmount();
    expect(debug).toHaveBeenCalledTimes(1);
    const [, counts] = debug.mock.calls[0] as [string, Record<string, number>];
    expect(counts).toEqual({ "unknown-method:tools/call": 2, "early:ui/notifications/initialized": 1, malformed: 1 });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("s3cr3t");
    debug.mockRestore();
  });
});

describe("host content policy", () => {
  it("comes first, replaces the view's doctype, and leaves the view's own policy to narrow it", () => {
    const view = '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'none\'"></head></html>';
    const doc = new DOMParser().parseFromString(withHostPolicy(view), "text/html");
    const policies = [...doc.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')].map((m) => m.getAttribute("content"));
    expect(policies).toEqual([HOST_CSP, "script-src 'none'"]);
    expect(withHostPolicy(view).match(/<!doctype/gi)).toHaveLength(1);
    for (const directive of ["default-src 'none'", "form-action 'none'", "base-uri 'none'"]) expect(HOST_CSP).toContain(directive);
    expect(HOST_CSP).not.toMatch(/connect-src|frame-src|img-src|https?:|\*/);
  });
});
