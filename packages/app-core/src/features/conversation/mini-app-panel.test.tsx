// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useDock } from "../../shell/mini-app-dock";
import { MiniAppPanel } from "./mini-app-panel";

function renderSheet(onClose = vi.fn(), variant: "panel" | "sheet" = "sheet") {
  useDock.getState().setApps([{ id: "wiki", name: "Wiki", mono: "WK", trust: "official", href: "/apps/wiki" }]);
  const view = render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({}),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <MemoryRouter>
        <button type="button">Opener</button>
        <MiniAppPanel appId="wiki" onClose={onClose} variant={variant} />
      </MemoryRouter>
    </RuntimeProvider>,
  );
  return { ...view, onClose };
}

describe("mini-app bottom sheet", () => {
  afterEach(() => {
    cleanup();
    useDock.getState().setApps([]);
  });

  it("keeps Tab inside the modal sheet in both directions", () => {
    renderSheet();
    const sheet = screen.getByRole("dialog", { name: "Wiki" });
    const close = within(sheet).getByRole("button");
    const openPage = within(sheet).getByRole("link");
    expect(document.activeElement).toBe(close);

    act(() => openPage.focus());
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(openPage);

    // Focus that escaped the sheet is pulled back in.
    act(() => screen.getByRole("button", { name: "Opener" }).focus());
    fireEvent.keyDown(window, { key: "Tab" });
    expect(sheet.contains(document.activeElement)).toBe(true);
  });

  it("names Escape as the close key, in the spec's key name and the shared label", () => {
    renderSheet();
    const sheet = screen.getByRole("dialog", { name: "Wiki" });
    const close = within(sheet).getByRole("button", { name: "Close app (Esc)" });
    expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(close.getAttribute("title")).toBe("Close app (Esc)");
  });

  it("closes on Escape, but not on the one that cancels a word in an input method", () => {
    const { onClose } = renderSheet();
    const close = within(screen.getByRole("dialog", { name: "Wiki" })).getByRole("button");
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    // WebKit marks that key only with code 229.
    fireEvent.keyDown(close, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("returns focus to what opened it when it closes", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = renderSheet();
    expect(document.activeElement).not.toBe(opener);
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("returns focus to the app's dock entry when a navigation opened the side panel", () => {
    // The shell focuses the screen's frame after a navigation: no control opened the panel.
    const frame = document.body.appendChild(document.createElement("div"));
    frame.className = "shell-route";
    frame.tabIndex = -1;
    const dock = document.body.appendChild(document.createElement("nav"));
    dock.className = "dock";
    dock.innerHTML = '<a href="/chat?app=wiki">Wiki</a>';
    frame.focus();
    const { unmount } = renderSheet(vi.fn(), "panel");
    act(() => screen.getByRole("button", { name: "Close app (Esc)" }).focus());
    unmount();
    expect(document.activeElement).toBe(dock.querySelector("a"));
    frame.remove();
    dock.remove();
  });
});
