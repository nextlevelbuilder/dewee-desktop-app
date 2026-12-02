// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { AppShell } from "../../shell/app-shell";
import { pinKey, saveDockPins } from "../../shell/dock-persistence";
import { type DockApp, useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";
import { DEMO_ME } from "./demo-data";
import { markPanelOpener } from "./mini-app-panel";
import { ChatRoom } from "./room";

const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };
const NOTES: DockApp = { id: "ghi-chu", name: "Ghi chú", mono: "GHI", trust: "official", href: "/apps/ghi-chu" };
const SERVER = "https://dewee.example";

/** A window `width` CSS pixels wide, as the room's own media query sees it. */
function viewport(width: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    return { matches: max ? width <= Number(max[1]) : false, media: query, addEventListener() {}, removeEventListener() {} };
  });
}

function signIn(workspace: string) {
  useSession.setState({
    server: SERVER,
    user: { id: DEMO_ME.id, name: DEMO_ME.name },
    workspace: { id: workspace, name: workspace },
    workspaces: [{ id: workspace, name: workspace }],
    switchingTo: null,
  });
}

/** The real shell (command palette, dock persistence) around a room, as the app routes it. */
function show(path: string) {
  const runtime: Runtime = {
    platform: "web",
    demo: true,
    // The host serves the mini-app view proxy here, so pinned apps open in the panel.
    appViewOrigin: "http://127.0.0.1:5174",
    transport: createFixtureTransport({
      ...demoHandlers,
      "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
    }),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter(
    [
      {
        path: "/chat/:roomId?",
        element: (
          <AppShell>
            <ChatRoom />
          </AppShell>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return router;
}

const panel = () => screen.findByRole("complementary", { name: "Lịch" });
const closeButton = (scope: HTMLElement) =>
  within(scope)
    .getAllByRole("button", { name: "Close app (Esc)" })
    .find((b) => b.hasAttribute("aria-keyshortcuts")) as HTMLElement;

beforeEach(() => {
  viewport(1440);
  window.localStorage.clear();
  signIn("ws-a");
  useDock.setState({ apps: [LICH], activeId: null, installed: null });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDock.setState({ apps: [], activeId: null, installed: null });
});

describe("Escape and a room's mini-app panel", () => {
  it("closing the command palette with Escape keeps the panel and its app open", async () => {
    const router = show("/chat/ops-don-hang?app=lich");
    await panel();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByRole("combobox");
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(router.state.location.search).toBe("?app=lich");
    expect(screen.getByRole("complementary", { name: "Lịch" })).toBeTruthy();
  });

  it("Escape in the composer with a draft keeps the panel open", async () => {
    const router = show("/chat/ops-don-hang?app=lich");
    await panel();
    const composer = document.querySelector(".cv-main textarea") as HTMLTextAreaElement;
    act(() => composer.focus());
    fireEvent.change(composer, { target: { value: "Còn bao nhiêu cuốn?" } });
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(router.state.location.search).toBe("?app=lich");
    expect(screen.getByRole("complementary", { name: "Lịch" })).toBeTruthy();
    expect(composer.value).toBe("Còn bao nhiêu cuốn?");
  });

  it("Escape on Close or in the panel header closes it and puts focus back in the room", async () => {
    const router = show("/chat/ops-don-hang?app=lich");
    const aside = await panel();
    const close = closeButton(aside);
    act(() => close.focus());
    fireEvent.keyDown(close, { key: "Escape" });
    expect(router.state.location.search).toBe("");
    expect(screen.queryByRole("complementary", { name: "Lịch" })).toBeNull();
    // The panel held focus and nothing on the page opened it: the app's dock entry takes it.
    const active = document.activeElement as HTMLElement;
    expect(active.closest("nav.dock")).toBeTruthy();
    expect(active.getAttribute("aria-label")).toBe("Lịch");

    await act(() => router.navigate("/chat/ops-don-hang?app=lich"));
    const again = await panel();
    const title = within(again).getByText("Lịch", { selector: "b" });
    fireEvent.keyDown(title, { key: "Escape" });
    expect(router.state.location.search).toBe("");
  });

  it("at 390px, closing the sheet opened from the room list leaves focus in the room, not on the page", async () => {
    viewport(390);
    const router = show("/chat?app=lich");
    const list = await screen.findByRole("navigation", { name: "Rooms" });
    const link = await within(list).findByRole("link", { name: /ops-đơn-hàng/ });
    act(() => link.focus());
    fireEvent.click(link);
    const sheet = await screen.findByRole("dialog", { name: "Lịch" });
    // The room link that opened it is gone with the list.
    expect(link.isConnected).toBe(false);
    expect(sheet.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(router.state.location.search).toBe("");
    expect(screen.queryByRole("dialog", { name: "Lịch" })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.isConnected).toBe(true);
  });

  describe("at 390px, closing the sheet returns focus to the control that opened it, never the composer", () => {
    const KHO: DockApp = { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/apps/kho" };
    const composer = () => document.querySelector(".cv-main textarea");

    /** Taps a message's "Open live" action. A tap does not focus a button on iOS Safari, so neither does this. */
    async function tapOpenLive() {
      useDock.setState({ apps: [LICH, KHO] });
      viewport(390);
      const router = show("/chat/ops-don-hang");
      const opener = (await screen.findAllByRole("button", { name: "Open live" }))[0] as HTMLElement;
      expect(document.activeElement).not.toBe(opener);
      fireEvent.click(opener);
      const sheet = await screen.findByRole("dialog", { name: "Kho hàng" });
      expect(sheet.contains(document.activeElement)).toBe(true);
      return { router, opener, sheet };
    }

    it("with Escape", async () => {
      const { router, opener } = await tapOpenLive();
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
      expect(router.state.location.search).toBe("");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(document.activeElement).not.toBe(composer());
    });

    it("with the close button", async () => {
      const { router, opener, sheet } = await tapOpenLive();
      fireEvent.click(closeButton(sheet));
      expect(router.state.location.search).toBe("");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(document.activeElement).not.toBe(composer());
    });

    it("from the room header when the opener is gone (a mini-app picked from the composer's menu)", async () => {
      viewport(390);
      const router = show("/chat/ops-don-hang");
      fireEvent.click(await screen.findByRole("button", { name: "Mini-app" }));
      const item = await screen.findByRole("menuitem", { name: /Lịch/ });
      act(() => item.focus());
      fireEvent.click(item);
      const sheet = await screen.findByRole("dialog", { name: "Lịch" });
      expect(item.isConnected).toBe(false);
      fireEvent.click(closeButton(sheet));
      expect(router.state.location.search).toBe("");
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
      expect(document.activeElement).not.toBe(composer());
    });

    it("never returns focus to a control that was pressed but did not open the panel", async () => {
      viewport(390);
      const router = show("/chat/ops-don-hang");
      // A tap on something else, then the panel opens from code (a shortcut, a link handler) right after.
      const unrelated = await screen.findByRole("button", { name: /Attach/ });
      fireEvent.click(unrelated);
      await act(() => router.navigate("/chat/ops-don-hang?app=lich"));
      const sheet = await screen.findByRole("dialog", { name: "Lịch" });
      fireEvent.keyDown(within(sheet).getAllByRole("button")[0] as HTMLElement, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).not.toBe(unrelated);
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
    });

    it("a wide window still falls back to the dock entry and then the composer, as before", async () => {
      const router = show("/chat/ops-don-hang");
      fireEvent.click(await screen.findByRole("button", { name: "Mini-app" }));
      const item = await screen.findByRole("menuitem", { name: /Lịch/ });
      act(() => item.focus());
      fireEvent.click(item);
      const aside = await panel();
      fireEvent.click(closeButton(aside));
      expect(router.state.location.search).toBe("");
      const active = document.activeElement as HTMLElement;
      expect(active.closest("nav.dock")).toBeTruthy();
      expect(active.getAttribute("aria-label")).toBe("Lịch");
    });
  });
  it("an id that is not a catalog id never reaches a link or the panel", async () => {
    viewport(1024);
    const router = show("/chat?app=x%26evil%3D1%23frag");
    await screen.findByRole("navigation", { name: "Rooms" });
    expect(router.state.location.pathname).toBe("/chat/ops-don-hang");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
    expect(document.querySelector(".apppanel")).toBeNull();
  });

  it("a pinned app that is not in this workspace's dock says so, with Close", async () => {
    useDock.setState({ apps: [] });
    const router = show("/chat/ops-don-hang?app=lich");
    const aside = await screen.findByRole("complementary", { name: "This app isn't available here" });
    expect(within(aside).getByRole("link", { name: "Browse apps" }).getAttribute("href")).toBe("/apps");
    fireEvent.click(closeButton(aside));
    expect(router.state.location.search).toBe("");
  });
});

describe("focus returns only to the control whose own click opened the panel", () => {
  const KHO: DockApp = { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/apps/kho" };
  const composer = () => document.querySelector(".cv-main textarea") as HTMLTextAreaElement;
  const attach = () => screen.findByRole("button", { name: /Attach/ });
  const openLive = async () => (await screen.findAllByRole("button", { name: "Open live" }))[0] as HTMLElement;
  /** After every handler of the last click has run. */
  const afterClick = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  /** Escape from inside the side panel, as a keyboard user closes it. */
  function closeFromInside(name: string) {
    const close = closeButton(screen.getByRole("complementary", { name }));
    act(() => close.focus());
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name })).toBeNull();
  }

  beforeEach(() => useDock.setState({ apps: [LICH, KHO] }));

  it("a press is forgotten once its click is handled, so an opening outside a click claims nothing", async () => {
    const router = show("/chat/ops-don-hang");
    const unrelated = await attach();
    fireEvent.click(unrelated);
    await afterClick();
    // A later opening outside any click (a shortcut, code) that still marks an opener.
    act(() => composer().focus());
    markPanelOpener("lich");
    await act(() => router.navigate("/chat/ops-don-hang?app=lich"));
    await panel();
    closeFromInside("Lịch");
    expect(document.activeElement).not.toBe(unrelated);
    expect(document.activeElement).toBe(composer());
  });

  it("a click that claims one app is not the opener of a different app", async () => {
    const router = show("/chat/ops-don-hang");
    const control = await attach();
    // The click marks itself as Kho's opener, but Lịch is what opens.
    const claimKho = () => markPanelOpener("kho");
    control.addEventListener("click", claimKho);
    fireEvent.click(control);
    control.removeEventListener("click", claimKho);
    act(() => composer().focus());
    await act(() => router.navigate("/chat/ops-don-hang?app=lich"));
    await panel();
    closeFromInside("Lịch");
    expect(document.activeElement).not.toBe(control);
    expect(document.activeElement).toBe(composer());
  });

  it("a later click drops a claim the panel never took", async () => {
    const router = show("/chat/ops-don-hang?app=kho");
    await screen.findByRole("complementary", { name: "Kho hàng" });
    // Kho is already open, so this click's claim is never taken.
    const live = await openLive();
    fireEvent.click(live);
    await afterClick();
    fireEvent.click(await attach());
    await afterClick();
    closeFromInside("Kho hàng");
    // Reopened by a shortcut while the composer has focus.
    act(() => composer().focus());
    await act(() => router.navigate("/chat/ops-don-hang?app=kho"));
    await screen.findByRole("complementary", { name: "Kho hàng" });
    closeFromInside("Kho hàng");
    expect(document.activeElement).not.toBe(live);
    expect(document.activeElement).toBe(composer());
  });

  it("another app opened into the open panel hands its close back to the control that opened it", async () => {
    const router = show("/chat/ops-don-hang");
    const live = await openLive();
    act(() => composer().focus());
    await act(() => router.navigate("/chat/ops-don-hang?app=lich"));
    await panel();
    fireEvent.click(live);
    await screen.findByRole("complementary", { name: "Kho hàng" });
    expect(router.state.location.search).toBe("?app=kho");
    closeFromInside("Kho hàng");
    expect(document.activeElement).toBe(live);
  });
});

describe("dock pins saved per workspace open as panels", () => {
  it("a pin restored for this workspace opens beside the room; another workspace's pin does not", async () => {
    useDock.setState({ apps: [] });
    const here = pinKey(useSession.getState()) as string;
    saveDockPins(here, ["lich"]);
    signIn("ws-b");
    saveDockPins(pinKey(useSession.getState()) as string, ["ghi-chu"]);
    signIn("ws-a");
    show("/chat/ops-don-hang?app=lich");
    // The catalog arrives (the demo shell publishes it); pins resolve against it.
    act(() => useDock.getState().setInstalled([LICH, NOTES]));
    expect(useDock.getState().apps.map((a) => a.id)).toEqual(["lich"]);
    const aside = await panel();
    expect(await within(aside).findByTitle("Lịch mini-app")).toBeTruthy();
    // Notes is pinned only in the other workspace, so it is not available here.
    cleanup();
    show("/chat/ops-don-hang?app=ghi-chu");
    expect(await screen.findByRole("complementary", { name: "This app isn't available here" })).toBeTruthy();
  });
});
