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

  it("allows the planned shortcuts that do not touch the stop chord", () => {
    // From the conflict-free map planned for the shell (inspector, sidebar, room moves).
    for (const keys of ["Mod+Shift+\\", "Mod+\\", "Alt+Up", "Alt+Shift+Down", "Alt+Shift+I"]) {
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: bind(keys) })).not.toThrow();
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
      { a: "a (Ctrl+K, test)", b: "b (Mod+K, test)", platform: "other" },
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
    expect(bindingMatches(key({ key: "?", shiftKey: true }), GLOBAL_SHORTCUTS.help)).toBe(true);
    expect(bindingMatches(key({ key: "?", shiftKey: true }, input), GLOBAL_SHORTCUTS.help)).toBe(false);
    const handled = key({ key: "?", shiftKey: true });
    handled.preventDefault();
    expect(bindingMatches(handled, GLOBAL_SHORTCUTS.help)).toBe(false);
  });

  it("opens the palette even while typing, as it always has", () => {
    const textarea = document.createElement("textarea");
    expect(bindingMatches(key({ key: "k", ctrlKey: true }, textarea), GLOBAL_SHORTCUTS.palette)).toBe(true);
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
