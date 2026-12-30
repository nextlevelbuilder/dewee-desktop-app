// @vitest-environment jsdom

import { type Availability, createCapabilities, type Locale } from "@dewee/core";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createTestRuntime } from "../features/start/test-runtime.test-utils";
import { type Platform, RuntimeProvider } from "../runtime";
import { ShortcutHelp, shortcutGroups } from "./shortcut-help";
import { onMac } from "./shortcut-platform.test-utils";

afterEach(cleanup);

function renderHelp(platform: Platform = "web", locale: Locale = "en", search: Availability = "live") {
  const { runtime } = createTestRuntime({ demo: false, platform, locale });
  runtime.capabilities = createCapabilities({ search });
  render(
    <RuntimeProvider runtime={runtime}>
      <ShortcutHelp open onClose={() => {}} />
    </RuntimeProvider>,
  );
  return screen.getByRole("dialog", { name: locale === "vi" ? "Phím tắt" : "Keyboard shortcuts" });
}

/** The keys shown next to a described shortcut, one string per key cap. */
function keysFor(dialog: HTMLElement, label: string): string[] {
  const term = within(dialog).getByText(label, { selector: "dt" });
  const keys = term.nextElementSibling?.querySelectorAll(".kbd") ?? [];
  return Array.from(keys, (k) => k.textContent ?? "");
}

describe("shortcut help", () => {
  it("shows Ctrl-key labels on Windows, Linux and the web", () => {
    const dialog = renderHelp();
    expect(keysFor(dialog, "Search or run a command")).toEqual(["Ctrl+K"]);
    expect(keysFor(dialog, "Show keyboard shortcuts")).toEqual(["?"]);
    expect(keysFor(dialog, "Stop an agent controlling this device")).toEqual(["Ctrl+Shift+."]);
    expect(keysFor(dialog, "Close a menu, dialog or side panel")).toEqual(["Esc"]);
    expect(keysFor(dialog, "Move between items in a menu or list")).toEqual(["↑", "↓"]);
    expect(keysFor(dialog, "Choose the highlighted item")).toEqual(["Enter"]);
    expect(keysFor(dialog, "Send a message")).toEqual(["Enter"]);
    expect(keysFor(dialog, "Start a new line in a message")).toEqual(["Shift+Enter"]);
    expect(keysFor(dialog, "Bold")).toEqual(["Ctrl+B"]);
    expect(keysFor(dialog, "Quote")).toEqual(["Ctrl+Shift+9"]);
    expect(keysFor(dialog, "Open a mini-app result in the side panel")).toEqual(["Ctrl+Enter"]);
    expect(dialog.textContent).not.toMatch(/[⌘⇧⌃⌥]/);
  });

  it("shows macOS glyphs on a Mac", () => {
    onMac();
    const dialog = renderHelp();
    expect(keysFor(dialog, "Search or run a command")).toEqual(["⌘K"]);
    expect(keysFor(dialog, "Stop an agent controlling this device")).toEqual(["⇧⌘."]);
    expect(keysFor(dialog, "Send a message")).toEqual(["↵"]);
    expect(keysFor(dialog, "Start a new line in a message")).toEqual(["⇧↵"]);
    expect(keysFor(dialog, "Open a mini-app result in the side panel")).toEqual(["⌘↵"]);
    expect(dialog.textContent).not.toContain("Ctrl");
  });

  it("groups the shortcuts under named sections", () => {
    const dialog = renderHelp();
    const headings = within(dialog).getAllByRole("heading", { level: 3 });
    expect(headings.map((h) => h.textContent)).toEqual(["Everywhere", "Moving around", "Menus and lists", "Writing messages", "Search"]);
    const messages = within(dialog).getByRole("region", { name: "Writing messages" });
    expect(within(messages).getByText("Send a message")).toBeTruthy();
    expect(within(messages).queryByText("Search or run a command")).toBeNull();
  });

  it("lists the desktop app menu's Settings and Quit only in the macOS desktop app", () => {
    onMac();
    const dialog = renderHelp("desktop");
    const app = within(dialog).getByRole("region", { name: "App menu" });
    expect(keysFor(app, "Open Settings")).toEqual(["⌘,"]);
    expect(keysFor(app, "Quit Dewee")).toEqual(["⌘Q"]);
  });

  it("leaves out the app menu where there is none", () => {
    const desktopElsewhere = renderHelp("desktop");
    expect(within(desktopElsewhere).queryByRole("region", { name: "App menu" })).toBeNull();
    cleanup();
    onMac();
    const webOnMac = renderHelp("web");
    expect(within(webOnMac).queryByRole("region", { name: "App menu" })).toBeNull();
  });

  it("lists the search keys only where search can be opened", () => {
    expect(within(renderHelp("web", "en", "demo")).getByRole("region", { name: "Search" })).toBeTruthy();
    for (const search of ["gated", "dark"] as const) {
      cleanup();
      const dialog = renderHelp("web", "en", search);
      expect(within(dialog).queryByRole("region", { name: "Search" })).toBeNull();
      expect(within(dialog).queryByText("Open a mini-app result in the side panel")).toBeNull();
    }
  });

  it("reads in Vietnamese", () => {
    const dialog = renderHelp("web", "vi");
    expect(within(dialog).getByRole("heading", { level: 2, name: "Phím tắt" })).toBeTruthy();
    expect(within(dialog).getByRole("region", { name: "Soạn tin nhắn" })).toBeTruthy();
    expect(keysFor(dialog, "Dừng agent đang điều khiển thiết bị này")).toEqual(["Ctrl+Shift+."]);
    expect(keysFor(dialog, "Xuống dòng trong tin nhắn")).toEqual(["Shift+Enter"]);
  });
});

describe("shortcutGroups", () => {
  const flat = (host: Platform, mac: boolean) =>
    shortcutGroups({ host, platform: mac ? "mac" : "other", search: true }).flatMap((g) => g.rows.flatMap((r) => r.keys));

  it("lists Ctrl/Cmd+F in the desktop app only, since a browser keeps it", () => {
    for (const mac of [true, false]) {
      expect(flat("desktop", mac)).toContain("Mod+F");
      expect(flat("web", mac)).not.toContain("Mod+F");
    }
  });

  it("lists the conversation list's filter on every host", () => {
    for (const host of ["web", "desktop"] as const) expect(flat(host, false)).toContain("Mod+Shift+2");
  });

  it("adds Settings and Quit for the macOS desktop app only", () => {
    expect(flat("desktop", true)).toEqual(expect.arrayContaining(["Mod+,", "Mod+Q"]));
    for (const [host, mac] of [
      ["desktop", false],
      ["web", true],
      ["web", false],
    ] as const) {
      expect(flat(host, mac)).not.toContain("Mod+,");
      expect(flat(host, mac)).not.toContain("Mod+Q");
    }
  });
});
