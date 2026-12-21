// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { RoomsCard } from "./home-cards";

function renderCard(demo: boolean) {
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <RouterProvider router={createMemoryRouter([{ path: "/", element: <RoomsCard data={undefined} load={{ status: "success" }} /> }])} />
    </RuntimeProvider>,
  );
}

describe("the Home rooms card with no rooms", () => {
  afterEach(cleanup);

  it("starts a conversation on a server without team rooms", () => {
    renderCard(false);
    expect(screen.getByRole("link", { name: "New conversation" }).getAttribute("href")).toBe("/chat/new");
  });

  it("creates a sample room in a demo build", () => {
    renderCard(true);
    expect(screen.getByRole("link", { name: "New room" }).getAttribute("href")).toBe("/rooms/new");
  });
});
