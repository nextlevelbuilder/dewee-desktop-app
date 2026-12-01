// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import AppDetailScreen from "../../screens/app-detail";
import AppInstallScreen from "../../screens/app-install";
import AppStoreScreen from "../../screens/app-store";
import PluginsScreen from "../../screens/plugins";
import { useDock } from "../../shell/mini-app-dock";

function renderAt(path: string, demo: boolean) {
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(demo ? DEMO_CAPABILITIES : {}),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: vi.fn(),
  };
  const router = createMemoryRouter(
    [
      { path: "/apps", element: <AppStoreScreen /> },
      { path: "/apps/:appId", element: <AppDetailScreen /> },
      { path: "/apps/:appId/install", element: <AppInstallScreen /> },
      { path: "/plugins", element: <PluginsScreen /> },
      { path: "*", element: <div>elsewhere</div> },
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

afterEach(() => {
  cleanup();
  useDock.setState({ apps: [], activeId: null });
});

describe("without a demo runtime", () => {
  it("explains that the catalog is not available and never shows sample apps", async () => {
    renderAt("/apps", false);
    expect(await screen.findByText("Mini-app catalog not available yet")).toBeTruthy();
    expect(screen.queryByText("Kho hàng")).toBeNull();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
  });

  it("explains that the connector list is not available", async () => {
    renderAt("/plugins", false);
    expect(await screen.findByText("Connector list not available yet")).toBeTruthy();
    expect(screen.queryByText("Google Sheets")).toBeNull();
  });
});

describe("with a demo runtime", () => {
  it("labels the catalog as demo data and filters it as the user types", async () => {
    renderAt("/apps", true);
    expect(await screen.findByText("Kho hàng")).toBeTruthy();
    expect(screen.getAllByText("DEMO DATA").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search mini-apps" }), { target: { value: "knowledge base" } });
    expect(await screen.findByText("Mini-apps shown: 1")).toBeTruthy();
    expect(screen.queryByText("Kho hàng")).toBeNull();
    expect(screen.getByText("AgentWiki")).toBeTruthy();
  });

  it("switches tabs from the keyboard", async () => {
    renderAt("/apps", true);
    const discover = await screen.findByRole("tab", { name: "Discover" });
    fireEvent.keyDown(discover, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Official" }).getAttribute("aria-selected")).toBe("true");
  });

  it("renders the install review but keeps Install disabled with an announced reason", async () => {
    renderAt("/apps/agentwiki/install", true);
    const install = await screen.findByRole("button", { name: /Install for/ });
    expect((install as HTMLButtonElement).disabled).toBe(true);
    const reason = document.getElementById(install.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toContain("Installing extensions is off in this build");
    const optional = screen.getByRole("checkbox", { name: /Read all room messages/ }) as HTMLInputElement;
    expect(optional.checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: /Read messages where/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("closes the install review with Escape", async () => {
    const router = renderAt("/apps/agentwiki/install", true);
    await screen.findByRole("button", { name: /Install for/ });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(router.state.location.pathname).toBe("/apps");
  });

  it("keeps money-moving and privileged actions disabled on the app page", async () => {
    renderAt("/apps/don-hang", true);
    const approve = await screen.findByRole("button", { name: "Approve refund" });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById(approve.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Requires approval in Dewee");
    for (const name of ["Add to rooms", "Settings", "Roll back"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("pins and unpins an installed app in the local dock", async () => {
    renderAt("/apps/lich", true);
    fireEvent.click(await screen.findByRole("button", { name: "Pin to dock" }));
    expect(useDock.getState().apps.map((a) => a.id)).toEqual(["lich"]);
    fireEvent.click(screen.getByRole("button", { name: "Unpin from dock" }));
    expect(useDock.getState().apps).toEqual([]);
  });

  it("shows a not-found state for an unknown app", async () => {
    renderAt("/apps/nope", true);
    expect(await screen.findByText("Mini-app not found")).toBeTruthy();
  });
});
