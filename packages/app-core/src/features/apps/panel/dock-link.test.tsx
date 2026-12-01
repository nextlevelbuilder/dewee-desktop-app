// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../../runtime";
import { type DockApp, MiniAppDock, useDock } from "../../../shell/mini-app-dock";
import { panelHref, safeAppId } from "./panel-link";

const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };

afterEach(() => {
  cleanup();
  useDock.getState().setApps([]);
});

function Where() {
  const l = useLocation();
  return <output>{`${l.pathname}${l.search}`}</output>;
}

describe("opening a pinned app as a panel", () => {
  it("targets the current room, keeping its other parameters, or the rooms page elsewhere", () => {
    expect(panelHref("lich", { pathname: "/chat/r1", search: "?q=1" })).toBe("/chat/r1?q=1&app=lich");
    expect(panelHref("lich", { pathname: "/chat/r1", search: "?app=kho" })).toBe("/chat/r1?app=lich");
    expect(panelHref("lich", { pathname: "/chat", search: "" })).toBe("/chat?app=lich");
  });

  it("drops anything that is not a catalog app id before it reaches a link", () => {
    expect(safeAppId("don-hang")).toBe("don-hang");
    expect(safeAppId("agent.wiki_2")).toBe("agent.wiki_2");
    for (const bad of [null, "", "a b&c", "x&evil=1#frag", "../x", "Lich", "-x", "x".repeat(129), "lịch"])
      expect(safeAppId(bad)).toBeNull();
    expect(panelHref("a b&c", { pathname: "/usage", search: "" })).toBe("/chat");
    expect(panelHref("x&evil=1#frag", { pathname: "/chat/r1", search: "?q=1&app=lich" })).toBe("/chat/r1?q=1");
    expect(panelHref("x#y", { pathname: "/chat/r1", search: "" })).toBe("/chat/r1");
  });

  it("opens from the dock beside the room on screen", () => {
    useDock.getState().setApps([LICH]);
    render(
      <RuntimeProvider
        runtime={{
          platform: "web",
          demo: true,
          transport: createFixtureTransport({}),
          capabilities: createCapabilities(DEMO_CAPABILITIES),
          preferences: createPreferences(memoryStorage(), "en"),
          openExternal: () => {},
        }}
      >
        <MemoryRouter initialEntries={["/chat/r1"]}>
          <MiniAppDock />
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </RuntimeProvider>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Lịch" }));
    expect(screen.getByRole("status").textContent).toBe("/chat/r1?app=lich");
  });
});
