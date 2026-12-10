// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import AppDetailScreen from "../../screens/app-detail";
import AppInstallScreen from "../../screens/app-install";
import AppSdkScreen from "../../screens/app-sdk";
import AppStoreScreen from "../../screens/app-store";
import PluginsScreen from "../../screens/plugins";
import { useDock } from "../../shell/mini-app-dock";

function renderAt(path: string, demo: boolean) {
  const openExternal = vi.fn();
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(demo ? DEMO_CAPABILITIES : {}),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal,
  };
  const router = createMemoryRouter(
    [
      { path: "/apps", element: <AppStoreScreen /> },
      { path: "/apps/sdk", element: <AppSdkScreen /> },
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
  return { router, openExternal };
}

/** A dark control: reachable (not natively disabled), marked aria-disabled, and describing its reason. */
function expectOff(el: HTMLElement, reason: string) {
  expect(el.getAttribute("aria-disabled")).toBe("true");
  expect((el as HTMLButtonElement).disabled).toBe(false);
  expect(document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent).toContain(reason);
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

  it("shows no sample app on the app page or the install review", async () => {
    renderAt("/apps/don-hang", false);
    expect(await screen.findByText("Mini-app catalog not available yet")).toBeTruthy();
    expect(screen.queryByText("Đơn hàng")).toBeNull();
    cleanup();
    renderAt("/apps/agentwiki/install", false);
    expect(await screen.findByText("Mini-app catalog not available yet")).toBeTruthy();
    expect(screen.queryByText("AgentWiki")).toBeNull();
    expect(screen.queryByRole("button", { name: /Install for/ })).toBeNull();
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

  it("uses the shared segmented tabs: Home/End, focus with the selection, tied to the panel, no inline style", async () => {
    renderAt("/apps", true);
    const discover = await screen.findByRole("tab", { name: "Discover" });
    discover.focus();
    fireEvent.keyDown(discover, { key: "End" });
    const installed = screen.getByRole("tab", { name: /^Installed \d+$/ });
    expect(installed.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(installed);
    expect(installed.id).toBe("app-store-tab-installed");
    expect(installed.getAttribute("aria-controls")).toBe("app-store-panel");
    expect(installed.classList.contains("seg-on")).toBe(true);
    expect(installed.getAttribute("style")).toBeNull();
    expect(installed.closest('[role="tablist"]')?.classList.contains("seg")).toBe(true);
    fireEvent.keyDown(installed, { key: "Home" });
    expect(screen.getByRole("tab", { name: "Discover" }).getAttribute("aria-selected")).toBe("true");
  });

  it("renders the install review read-only with Install dark and its reason announced", async () => {
    renderAt("/apps/agentwiki/install", true);
    expectOff(await screen.findByRole("button", { name: /Install for/ }), "Installing extensions is off in this build");
    for (const name of [/Read all room messages/, /Read messages where/]) {
      expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).disabled).toBe(true);
    }
    expect((screen.getByRole("checkbox", { name: /Read all room messages/ }) as HTMLInputElement).checked).toBe(false);
    const scope = screen.getByRole("combobox", { name: "Who can use it" }) as HTMLSelectElement;
    expect(scope.disabled).toBe(true);
    expect(document.getElementById(scope.getAttribute("aria-describedby") ?? "")?.textContent).toContain("off in this build");
  });

  it("marks install-route notices about sample apps as demo data", async () => {
    renderAt("/apps/kho/install", true);
    expect(await screen.findByText("Already installed")).toBeTruthy();
    expect(screen.getByText("DEMO DATA")).toBeTruthy();
  });

  it("closes the install review with Escape", async () => {
    const { router } = renderAt("/apps/agentwiki/install", true);
    await screen.findByRole("button", { name: /Install for/ });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(router.state.location.pathname).toBe("/apps");
  });

  it("leaves Escape to an unrelated text field instead of closing the review", async () => {
    const { router } = renderAt("/apps/agentwiki/install", true);
    await screen.findByRole("button", { name: /Install for/ });
    const field = document.createElement("input");
    document.body.appendChild(field);
    fireEvent.keyDown(field, { key: "Escape" });
    field.remove();
    expect(router.state.location.pathname).toBe("/apps/agentwiki/install");
  });

  it("keeps money-moving and privileged actions dark on the app page", async () => {
    renderAt("/apps/don-hang", true);
    expectOff(await screen.findByRole("button", { name: "Approve refund" }), "Requires approval in Dewee");
    for (const name of ["Add to rooms", "Settings", "Roll back"]) {
      expectOff(screen.getByRole("button", { name }), "off in this build");
    }
    expectOff(screen.getByRole("button", { name: "Open panel" }), "Pin this app to the dock first");
  });

  it("opens a pinned app as a panel beside a room", async () => {
    const { router } = renderAt("/apps/lich", true);
    fireEvent.click(await screen.findByRole("button", { name: "Pin to dock" }));
    const open = screen.getByRole("link", { name: "Open panel" });
    expect(screen.queryByText("Pin this app to the dock first; then it opens as a panel beside a room.")).toBeNull();
    fireEvent.click(open);
    expect(`${router.state.location.pathname}${router.state.location.search}`).toBe("/chat?app=lich");
    useDock.getState().setApps([]);
  });

  it("pins and unpins an installed app in the local dock", async () => {
    renderAt("/apps/lich", true);
    const pin = await screen.findByRole("button", { name: "Pin to dock" });
    expect(pin.hasAttribute("aria-pressed")).toBe(false);
    fireEvent.click(pin);
    expect(useDock.getState().apps.map((a) => a.id)).toEqual(["lich"]);
    fireEvent.click(screen.getByRole("button", { name: "Unpin from dock" }));
    expect(useDock.getState().apps).toEqual([]);
  });

  it("shows a not-found state for an unknown app", async () => {
    renderAt("/apps/nope", true);
    expect(await screen.findByText("Mini-app not found")).toBeTruthy();
  });

  it("keeps connector actions dark and names conformance rows like their cards", async () => {
    renderAt("/plugins", true);
    expect(await screen.findByRole("rowheader", { name: "Google Sheets" })).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "Legacy ERP" })).toBeTruthy();
    for (const name of ["Add MCP server", "Import package…", "Choose file", "Reconnect"]) {
      expectOff(screen.getByRole("button", { name }), "off in this build");
    }
  });
});

describe("build a mini-app page", () => {
  it("opens documentation only through runtime.openExternal and keeps publishing dark", async () => {
    const { openExternal } = renderAt("/apps/sdk", false);
    fireEvent.click(await screen.findByRole("button", { name: /^Docs/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Agent Plugins 1\.0\.0/ }));
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual([
      "https://github.com/nextlevelbuilder/dewee-desktop-app/blob/main/docs/PLUGIN-COMPATIBILITY.md",
      "https://agent-plugins.org/",
    ]);
    expectOff(screen.getByRole("button", { name: "New mini-app" }), "not available in this build");
    expectOff(screen.getByRole("button", { name: "Submit to community" }), "public marketplace");
  });
});
