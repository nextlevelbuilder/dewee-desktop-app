// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { STOP_SHORTCUT } from "./device-control";
import {
  bindingMatches,
  defineShortcuts,
  findShortcutConflicts,
  GLOBAL_SHORTCUTS,
  isTypingTarget,
  RESERVED_SHORTCUTS,
  type ShortcutBinding,
} from "./shortcut-registry";

const bind = (keys: string): ShortcutBinding => ({ keys, label: "scPalette", owner: "test" });

describe("the global shortcut registry", () => {
  it("has no conflicts among its shortcuts or with reserved keys, on macOS or elsewhere", () => {
    expect(findShortcutConflicts(GLOBAL_SHORTCUTS)).toEqual([]);
  });

  it("holds the shipped global shortcuts unchanged", () => {
    expect(GLOBAL_SHORTCUTS.palette.keys).toBe("Mod+K");
    expect(GLOBAL_SHORTCUTS.help.keys).toBe("?");
    expect(GLOBAL_SHORTCUTS.stop.keys).toBe(STOP_SHORTCUT);
    expect(STOP_SHORTCUT).toBe("Mod+Shift+.");
  });

  it("refuses any shortcut that would fire on the emergency stop chord", () => {
    for (const keys of ["Mod+Shift+.", "Mod+.", "Mod+>", "Cmd+Shift+."]) {
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: bind(keys) })).toThrow(/stop \(Mod\+Shift\+\./);
    }
  });

  it("refuses browser-owned shifted, tab and navigation keys on every host they are taken on", () => {
    const refused = [
      "Mod+Shift+R",
      "Mod+Shift+W",
      "Ctrl+Shift+Tab",
      "Mod+[",
      "Mod+]",
      "Mod+Shift+[",
      "Alt+Left",
      "Alt+ArrowRight",
      "Mod+1",
      "Mod+9",
      "Mod+F",
      "Mod+P",
      "Mod+D",
      "Mod+H",
      "Mod+M",
      "Mod+C",
    ];
    for (const keys of refused) {
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: bind(keys) }), keys).toThrow(/reserved/);
    }
  });

  it("lets a desktop-only binding take the keys a browser owns only for its tabs and history", () => {
    for (const keys of ["Mod+[", "Mod+]", "Mod+1", "Mod+9"]) {
      const desktop: ShortcutBinding = { ...bind(keys), hosts: ["desktop"] };
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: desktop }), keys).not.toThrow();
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: { ...desktop, hosts: ["web"] } }), keys).toThrow(/\(web\)/);
    }
    // Reload, find and back stay taken on the desktop, whose WebView acts on them too.
    for (const keys of ["Mod+R", "Mod+F", "Alt+Left"]) {
      expect(() => defineShortcuts({ other: { ...bind(keys), hosts: ["desktop"] } }), keys).toThrow(/\(desktop\)/);
    }
  });

  it("checks two bindings against each other only on hosts they share", () => {
    const web: ShortcutBinding = { ...bind("Mod+J"), hosts: ["web"] };
    const desktop: ShortcutBinding = { ...bind("Mod+J"), hosts: ["desktop"] };
    expect(findShortcutConflicts({ web, desktop })).toEqual([]);
    expect(findShortcutConflicts({ web, both: bind("Mod+J") })).toHaveLength(1);
  });

  it("allows the planned shortcuts that no browser, menu or the stop chord owns", () => {
    for (const keys of ["Mod+Shift+\\", "Mod+\\", "Alt+Up", "Alt+Shift+Down", "Alt+Shift+I"]) {
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: bind(keys) }), keys).not.toThrow();
    }
  });

  it("reports that Mod+K already fires on Mod+Shift+K, so a quick filter there needs Mod+K tightened first", () => {
    const conflicts = findShortcutConflicts({ ...GLOBAL_SHORTCUTS, filter: bind("Mod+Shift+K") });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.a).toMatch(/^palette/);
    expect(conflicts[0]?.b).toMatch(/^filter/);
  });

  it("leaves a reserved key alone when the binding adds Shift, since browsers match Shift exactly", () => {
    expect(() => defineShortcuts({ a: bind("Mod+Shift+L") })).not.toThrow();
    expect(() => defineShortcuts({ a: bind("Mod+L") })).toThrow(/reserved Mod\+L/);
    // Without Shift named, our listener would also take the reserved Mod+Shift+T.
    const takesShifted = findShortcutConflicts({ a: bind("Mod+T") }).map((c) => c.b);
    expect(takesShifted).toContain("reserved Mod+Shift+T (browser: reopen closed tab)");
  });

  it("refuses browser and desktop-menu keys, and duplicates written differently", () => {
    expect(() => defineShortcuts({ a: bind("Mod+W") })).toThrow(/reserved Mod\+W/);
    expect(() => defineShortcuts({ a: bind("Mod+Q") })).toThrow(/Quit/);
    expect(() => defineShortcuts({ a: bind("Ctrl+R") })).toThrow(/on other/);
    expect(() => defineShortcuts({ a: bind("Esc"), b: bind("Escape") })).toThrow(/a \(Esc.*b \(Escape/);
    expect(findShortcutConflicts({ a: bind("Ctrl+K"), b: bind("Mod+K") })).toEqual([
      { a: "a (Ctrl+K, test)", b: "b (Mod+K, test)", platform: "other", host: "web" },
    ]);
    expect(RESERVED_SHORTCUTS.length).toBeGreaterThan(0);
  });
});

describe("bindingMatches", () => {
  const key = (init: KeyboardEventInit, target?: EventTarget) => {
    const e = new KeyboardEvent("keydown", { cancelable: true, ...init });
    if (target) Object.defineProperty(e, "target", { value: target });
    return e;
  };

  it("opens help with ? only outside text entry and when nothing handled the key", () => {
    const input = document.createElement("input");
    expect(bindingMatches(key({ key: "?", shiftKey: true }), GLOBAL_SHORTCUTS.help, "web")).toBe(true);
    expect(bindingMatches(key({ key: "?", shiftKey: true }, input), GLOBAL_SHORTCUTS.help, "web")).toBe(false);
    const handled = key({ key: "?", shiftKey: true });
    handled.preventDefault();
    expect(bindingMatches(handled, GLOBAL_SHORTCUTS.help, "web")).toBe(false);
  });

  it("opens the palette even while typing, as it always has", () => {
    const textarea = document.createElement("textarea");
    expect(bindingMatches(key({ key: "k", ctrlKey: true }, textarea), GLOBAL_SHORTCUTS.palette, "desktop")).toBe(true);
  });

  it("does not run a binding on a host it is not registered for", () => {
    const desktopOnly: ShortcutBinding = { ...bind("Ctrl+J"), hosts: ["desktop"] };
    expect(bindingMatches(key({ key: "j", ctrlKey: true }), desktopOnly, "desktop")).toBe(true);
    expect(bindingMatches(key({ key: "j", ctrlKey: true }), desktopOnly, "web")).toBe(false);
  });

  it("recognises text entry targets", () => {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    expect(isTypingTarget(checkbox)).toBe(false);
    expect(isTypingTarget(document.createElement("input"))).toBe(true);
    expect(isTypingTarget(document.createElement("select"))).toBe(true);
    expect(isTypingTarget(null)).toBe(false);
  });
});
