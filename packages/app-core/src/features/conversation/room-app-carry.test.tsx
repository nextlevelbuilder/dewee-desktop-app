// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";
import { DEMO_ME } from "./demo-data";
import { ChatRoom } from "./room";

/** A window `width` CSS pixels wide, as the room's own media query sees it. */
function viewport(width: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: max ? width <= Number(max[1]) : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    };
  });
}

function Where() {
  const l = useLocation();
  return <output aria-label="location">{`${l.pathname}${l.search}`}</output>;
}

function show(path: string) {
  const runtime: Runtime = {
    platform: "web",
    demo: true,
    transport: createFixtureTransport({
      ...demoHandlers,
      "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
    }),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws", name: "Demo" });
  useDock.getState().setApps([{ id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" }]);
  // A data router, as the app uses: the room's leave guard needs one.
  const router = createMemoryRouter(
    [
      {
        path: "/chat/:roomId?",
        element: (
          <>
            <ChatRoom />
            <Where />
          </>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

const location = () => screen.getByRole("status", { name: "location" }).textContent;

describe("a mini-app asked for from the rooms page", () => {
  beforeEach(() => viewport(390));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useDock.getState().setApps([]);
  });

  it("at 390px stays open in the room picked from the list, as a bottom sheet", async () => {
    show("/chat?app=lich");
    const list = await screen.findByRole("navigation", { name: "Rooms" });
    // The list comes first on a narrow window; no sheet hides it.
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(await within(list).findByRole("link", { name: /ops-đơn-hàng/ }));
    expect(location()).toBe("/chat/ops-don-hang?app=lich");
    expect(await screen.findByRole("dialog", { name: "Lịch" })).toBeTruthy();
  });

  it("leaves room links alone when no app was asked for", async () => {
    show("/chat");
    const list = await screen.findByRole("navigation", { name: "Rooms" });
    expect((await within(list).findByRole("link", { name: /ops-đơn-hàng/ })).getAttribute("href")).toBe("/chat/ops-don-hang");
  });

  it("does not change wide-window room links, where the panel sits beside the open room", async () => {
    viewport(1440);
    show("/chat/ops-don-hang?app=lich");
    const list = await screen.findByRole("navigation", { name: "Rooms" });
    expect((await within(list).findByRole("link", { name: /marketing-tết/ })).getAttribute("href")).toBe("/chat/marketing-tet");
  });
});
