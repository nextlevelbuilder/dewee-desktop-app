// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, Link, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useListKeys, useSidebarHidden } from "../features/conversation/list-keys";
import type { Platform } from "../runtime";
import { RuntimeProvider } from "../runtime";
import { useNavigationShortcuts } from "./navigation-shortcuts";
import { useSession } from "./session";
import { bindingMatches, GLOBAL_SHORTCUTS, WORKSPACE_SHORTCUTS } from "./shortcut-registry";

afterEach(() => {
  cleanup();
  useSidebarHidden.setState({ hidden: false });
});

function Screen({ host }: { host: Platform }) {
  useNavigationShortcuts(host);
  return null;
}

function List() {
  const list = { current: null as HTMLElement | null };
  useListKeys(list);
  const hidden = useSidebarHidden((s) => s.hidden);
  return (
    <aside
      className="cv-side"
      ref={(el) => {
        list.current = el;
      }}
      hidden={hidden}
    >
      <nav data-conversations="">
        {["a", "b", "c"].map((id) => (
          <Link key={id} to={`/chat/${id}`} className="list-i" aria-current={location(id)} data-unread={id === "c" ? "" : undefined}>
            {id}
          </Link>
        ))}
      </nav>
    </aside>
  );
}
let open = "a";
const location = (id: string) => (id === open ? ("page" as const) : undefined);

function setup(host: Platform) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <>
            <header className="topbar">
              <button type="button">top</button>
            </header>
            <List />
            <main>
              <textarea aria-label="box" />
            </main>
            <Screen host={host} />
          </>
        ),
      },
    ],
    { initialEntries: ["/", "/chat/a"], initialIndex: 1 },
  );
  render(
    <RuntimeProvider
      runtime={
        {
          platform: host,
          demo: false,
          preferences: (select: (s: { locale: string }) => unknown) => select({ locale: "en" }),
          capabilities: { get: () => "live" },
        } as never
      }
    >
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return router;
}
const press = (key: string, init: KeyboardEventInit = {}, target: Window | Element = window) =>
  act(() => void fireEvent.keyDown(target, { key, ...init }));

describe("moving around by keyboard", () => {
  it("walks the conversations, jumps to unread ones and hides the list", async () => {
    open = "a";
    const router = setup("web");
    press("ArrowDown", { altKey: true });
    expect(router.state.location.pathname).toBe("/chat/b");
    open = "a";
    await act(() => router.navigate("/chat/a"));
    press("ArrowUp", { altKey: true });
    expect(router.state.location.pathname).toBe("/chat/c");
    open = "a";
    await act(() => router.navigate("/chat/a"));
    press("ArrowDown", { altKey: true, shiftKey: true });
    expect(router.state.location.pathname).toBe("/chat/c");
    press("\\", { ctrlKey: true, code: "Backslash" });
    expect(useSidebarHidden.getState().hidden).toBe(true);
    press("|", { ctrlKey: true, shiftKey: true, code: "Backslash" });
    expect(useSidebarHidden.getState().hidden).toBe(true);
  });

  it("keeps the desktop keys to the desktop app", async () => {
    const router = setup("web");
    press("[", { ctrlKey: true, code: "BracketLeft" });
    press("F6");
    expect(router.state.location.pathname).toBe("/chat/a");
    expect(document.activeElement).toBe(document.body);
    cleanup();
    const desktop = setup("desktop");
    press("[", { ctrlKey: true, code: "BracketLeft" });
    await vi.waitFor(() => expect(desktop.state.location.pathname).toBe("/"));
    press("i", { altKey: true, shiftKey: true, code: "KeyI" });
    await vi.waitFor(() => expect(desktop.state.location.pathname).toBe("/inbox"));
    press("F6");
    expect(document.activeElement).toBe(screen.getByText("top"));
    press("F6");
    expect(document.activeElement).toBe(screen.getByText("a"));
    press("F6", { shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText("top"));
  });

  it("switches workspace by its place in the list, and ignores a place with none", async () => {
    useSession.getState().setSession({ id: "me", name: "Minh" }, { id: "one", name: "One" });
    useSession.setState({
      switcher: async (id) => ({ id, name: "Two" }),
      workspaces: [
        { id: "one", name: "One" },
        { id: "two", name: "Two" },
      ],
    });
    setup("desktop");
    press("3", { ctrlKey: true, code: "Digit3" });
    expect(useSession.getState().switchingTo).toBeNull();
    press("2", { ctrlKey: true, code: "Digit2" });
    await vi.waitFor(() => expect(useSession.getState().workspace?.id).toBe("two"));
  });

  it("never fires any of them on the emergency stop", () => {
    const stop = new KeyboardEvent("keydown", { key: ">", code: "Period", ctrlKey: true, shiftKey: true });
    const all = [
      ...Object.entries(GLOBAL_SHORTCUTS)
        .filter(([id]) => id !== "stop")
        .map(([, b]) => b),
      ...WORKSPACE_SHORTCUTS,
    ];
    for (const host of ["web", "desktop"] as const) expect(all.filter((b) => bindingMatches(stop, b, host))).toEqual([]);
  });
});
