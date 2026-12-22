// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { demoHandlers } from "../../features/conversation/demo";
import { DEMO_ME } from "../../features/conversation/demo-data";
import { discardUnsettled } from "../../features/conversation/unsettled";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import ThreadScreen from ".";

function open(path: string) {
  useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws", name: "Demo" });
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: true,
        transport: createFixtureTransport(demoHandlers),
        capabilities: createCapabilities(DEMO_CAPABILITIES),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      {/* A data router, as the app uses: conversation screens guard leaving with `useBlocker`. */}
      <RouterProvider router={createMemoryRouter([{ path: "/dm/:peerId?", element: <ThreadScreen /> }], { initialEntries: [path] })} />
    </RuntimeProvider>,
  );
}

describe("find in a direct conversation", () => {
  afterEach(() => {
    cleanup();
    discardUnsettled();
  });

  it("finds a word from the button in the header", async () => {
    open("/dm/mai");
    fireEvent.click(await screen.findByRole("button", { name: "Find in this conversation" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Find in this conversation" }), { target: { value: "ngan sach" } });
    expect(document.querySelector(".cv-find-count")?.textContent).toBe("1 of 1");
    expect(document.querySelector('li.msg[aria-current="true"]')?.textContent).toContain("ngân sách");
  });

  it("offers no find where there is nothing to look in", async () => {
    open("/dm/bao");
    await screen.findByRole("heading", { level: 1, name: "Bảo" });
    expect(screen.queryByRole("button", { name: "Find in this conversation" })).toBeNull();
  });
});
