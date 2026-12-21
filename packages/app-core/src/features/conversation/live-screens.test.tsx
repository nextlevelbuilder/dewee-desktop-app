// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import NewRoomScreen from "../../screens/new-room";
import SearchScreen from "../../screens/search";
import ThreadScreen from "../../screens/thread";
import WidgetsScreen from "../../screens/widgets";
import { useSession } from "../../shell/session";
import { discardUnsettled } from "./unsettled";

/** Renders a screen as a live (non-demo) build sees it: no sample data, no fixture methods. */
function renderLive(path: string, route: string, element: ReactNode) {
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
  return render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      {/* A data router, as the app uses: conversation screens guard leaving with `useBlocker`. */}
      <RouterProvider router={createMemoryRouter([{ path: route, element }], { initialEntries: [path] })} />
    </RuntimeProvider>,
  );
}

describe("conversation screens in a live build", () => {
  afterEach(() => {
    cleanup();
    discardUnsettled();
  });

  it("explains that direct messages need server support", () => {
    renderLive("/dm/p-1", "/dm/:peerId?", <ThreadScreen />);
    expect(screen.getByText("Direct messages need server support")).toBeTruthy();
    expect(screen.getByRole("link", { name: /chat/i }).getAttribute("href")).toBe("/chat");
  });

  it("explains that creating rooms needs server support", () => {
    renderLive("/rooms/new", "/rooms/new", <NewRoomScreen />);
    expect(screen.getByText("Creating rooms needs server support")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("shows no widget samples", () => {
    renderLive("/widgets", "/widgets", <WidgetsScreen />);
    expect(screen.getByText("Widget samples are in preview builds")).toBeTruthy();
  });

  it("says message and task search are not available instead of reporting no matches", () => {
    renderLive("/search?q=b%C3%A1o&scope=messages", "/search", <SearchScreen />);
    expect(screen.getByText("Not searchable yet")).toBeTruthy();
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByText("Not searchable yet")).toBeTruthy();
    // Commands stay searchable from this client's own navigation.
    fireEvent.click(screen.getByRole("button", { name: "Commands" }));
    // A server without team rooms starts a conversation instead.
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "conversation" } });
    expect(screen.getByRole("link", { name: /^Start a new conversation/ }).getAttribute("href")).toBe("/chat/new");
    expect(screen.queryByRole("link", { name: /^Create a new room/ })).toBeNull();
  });
});
