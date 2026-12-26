// @vitest-environment jsdom

import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Composer } from "../features/conversation/composer";
import { discardUnsettled } from "../features/conversation/unsettled";
import { setup as showSharingScreen } from "../features/sharing/screen-test-utils";
import { SessionScoped } from "../features/start/session-observer";
import { createTestRuntime, renderScreen, TEST_ACCOUNT } from "../features/start/test-runtime.test-utils";
import ControlModes from "../screens/control-modes";
import Devices from "../screens/devices";
import SearchScreen from "../screens/search";
import WorkbenchScreen from "../screens/workbench";
import WorkbenchChatScreen from "../screens/workbench-chat";
import { AppShell } from "./app-shell";
import { useDock } from "./mini-app-dock";
import { useSession } from "./session";
import { onMac } from "./shortcut-platform.test-utils";

// jsdom has no layout, so it has no scrollIntoView; search scrolls its active result into view.
beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  cleanup();
  discardUnsettled();
  useDock.setState({ apps: [] });
});

function show(element: ReactElement, path = "/") {
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false, platform: "web" });
  return renderScreen(runtime, element, path);
}

const kbds = (root: ParentNode) => Array.from(root.querySelectorAll(".kbd"), (k) => k.textContent);

/**
 * Every place outside the help sheet that shows a shortcut, with what it must read on
 * Windows/Linux/web and on macOS. The keys come from one formatter, so neither platform
 * may show the other's labels.
 */
const PLATFORMS = [
  {
    name: "Windows, Linux and the web",
    mac: false,
    palette: { label: "Ctrl+K", aria: "Control+K" },
    hint: ["Enter to send", "Shift+Enter adds a new line"],
    spokenHint: "Enter to send. Shift+Enter adds a new line",
    search: ["Esc", "↑↓", "Enter", "Ctrl+Enter"],
    interrupt: "Interrupt Ctrl+C",
    composer: "Ctrl+Enter",
    stop: "Stop Ctrl+Shift+.",
    stopSpoken: "Stop Ctrl+Shift+.",
    consent: "Agents cannot approve this for you. Stop with Ctrl+Shift+..",
    foreign: /[⌘⇧⌥⌃↵]/,
  },
  {
    name: "macOS",
    mac: true,
    palette: { label: "⌘K", aria: "Meta+K" },
    hint: ["↵ to send", "⇧↵ adds a new line"],
    spokenHint: "Return to send. Shift+Return adds a new line",
    search: ["Esc", "↑↓", "↵", "⌘↵"],
    interrupt: "Interrupt ⌃C",
    composer: "⌘↵",
    stop: "Stop ⇧⌘.",
    stopSpoken: "Stop Shift+Command+.",
    consent: "Agents cannot approve this for you. Stop with ⇧⌘..",
    foreign: /Ctrl|Shift\+|Enter\b/,
  },
] as const;

describe.each(PLATFORMS)("shortcut labels on $name", (p) => {
  const platform = () => {
    if (p.mac) onMac();
  };

  it("labels the palette in the top bar and opens it with that shortcut", () => {
    platform();
    show(
      <SessionScoped>
        <AppShell>
          <p>workspace</p>
        </AppShell>
      </SessionScoped>,
    );
    const search = screen.getByRole("button", { name: /^Search/ });
    expect(kbds(search)).toEqual([p.palette.label]);
    expect(search.getAttribute("aria-keyshortcuts")).toBe(p.palette.aria);
    // The other platform's modifier does nothing.
    fireEvent.keyDown(window, { key: "k", ctrlKey: p.mac, metaKey: !p.mac });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "k", ctrlKey: !p.mac, metaKey: p.mac });
    const palette = screen.getByRole("dialog");
    expect(within(palette).getByRole("option", { name: /Keyboard shortcuts/ }).textContent).toContain("?");
  });

  it("explains send and new line in the composer", () => {
    platform();
    show(<Composer draftKey="room:s-1" placeholder="Message" onSend={() => {}} />);
    const box = screen.getByRole("textbox", { name: "Message" });
    const hint = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    // Seen: this platform's key labels, in the hint and its tooltip.
    expect(hint?.querySelector('[aria-hidden="true"]')?.textContent).toBe(p.hint[0]);
    expect(hint?.getAttribute("title")).toBe(p.hint[1]);
    // Heard: key names in words, never glyphs.
    expect(hint?.querySelector(".sr")?.textContent).toBe(p.spokenHint);
  });

  it("shows the search keys", () => {
    platform();
    // The side panel key is named only on a result that has a panel, as a mini-app does.
    useDock.setState({ apps: [{ id: "kho", name: "Kho Sales", mono: "KHO", trust: "official", href: "/apps/kho" }] });
    show(<SearchScreen />, "/search");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "kho" } });
    const keys = kbds(document.body);
    expect(keys[0]).toBe(p.search[0]);
    expect(keys.slice(-3)).toEqual(p.search.slice(1));
    expect(keys.join(" ")).not.toMatch(p.foreign);
  });

  it("labels the workbench's interrupt and send keys", () => {
    platform();
    show(<WorkbenchScreen />);
    expect(screen.getByRole("button", { name: p.interrupt })).toBeTruthy();
    cleanup();
    show(<WorkbenchChatScreen />);
    expect(kbds(document.body)).toContain(p.composer);
  });

  it("names the stop key in the Devices consent footer", () => {
    platform();
    showSharingScreen(Devices);
    expect(screen.getByText(p.consent)).toBeTruthy();
  });

  it("labels the delegated-control stop key", () => {
    platform();
    showSharingScreen(ControlModes);
    const button = screen.getByRole("button", { name: p.stopSpoken });
    expect(button.querySelector('[aria-hidden="true"]')?.textContent).toBe(p.stop);
    expect(button.querySelector(".sr")?.textContent).toBe(p.stopSpoken);
  });
});
