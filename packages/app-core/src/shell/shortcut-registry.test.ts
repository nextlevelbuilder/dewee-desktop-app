// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { STOP_SHORTCUT } from "./device-control";
import { onMac } from "./shortcut-platform.test-utils";
import {
  bindingMatches,
  COMPOSER_SHORTCUTS,
  defineShortcuts,
  findShortcutConflicts,
  GLOBAL_SHORTCUTS,
  isTypingTarget,
  RESERVED_SHORTCUTS,
  type ShortcutBinding,
} from "./shortcut-registry";

const bind = (keys: string): ShortcutBinding => ({ keys, label: "scPalette", owner: "test" });
/**
 * The registry without the keys for the side panel and for moving around, to ask what a
 * planned binding would collide with when a key those now hold was still free.
 */
const { inspector, inspectorWeb, sidebar, previous, previousMac, next, nextMac, previousUnread, previousUnreadMac, ...others } =
  GLOBAL_SHORTCUTS;
const { nextUnread, nextUnreadMac, inbox, historyBack, historyForward, region, ...BEFORE } = others;

describe("the global shortcut registry", () => {
  it("has no conflicts among its shortcuts or with reserved keys, on macOS or elsewhere", () => {
    expect(findShortcutConflicts(GLOBAL_SHORTCUTS)).toEqual([]);
  });

  it("has no conflicts between the composer's format keys and the global or reserved keys", () => {
    expect(findShortcutConflicts({ ...GLOBAL_SHORTCUTS, ...COMPOSER_SHORTCUTS })).toEqual([]);
  });

  it("leaves a reserved shifted key to its owner only when the binding refuses Shift", () => {
    expect(() => defineShortcuts({ a: bind("Mod+B") })).toThrow(/bookmarks bar/);
    expect(() => defineShortcuts({ a: { ...bind("Mod+B"), exactShift: true } })).not.toThrow();
    expect(() => defineShortcuts({ a: { ...bind("Mod+T"), exactShift: true } })).toThrow(/new tab/);
    expect(findShortcutConflicts({ a: { ...bind("Mod+B"), exactShift: true }, b: { ...bind("Mod+B"), exactShift: true } })).toHaveLength(1);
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
      expect(() => defineShortcuts({ ...BEFORE, other: desktop }), keys).not.toThrow();
      expect(() => defineShortcuts({ ...BEFORE, other: { ...desktop, hosts: ["web"] } }), keys).toThrow(/\(web\)/);
    }
    // Reload, next match and back stay taken on the desktop, whose WebView acts on them too.
    for (const keys of ["Mod+R", "Mod+G", "Alt+Left"]) {
      expect(() => defineShortcuts({ other: { ...bind(keys), hosts: ["desktop"] } }), keys).toThrow(/\(desktop\)/);
    }
  });

  it("opens the app's find on Mod+F on the desktop only, and leaves the key to the browser's on the web", () => {
    const press = (init = {}) => new KeyboardEvent("keydown", { key: "f", ctrlKey: true, ...init });
    const { find } = GLOBAL_SHORTCUTS;
    expect(bindingMatches(press(), find, "desktop")).toBe(true);
    expect(bindingMatches(press({ shiftKey: true }), find, "desktop")).toBe(false);
    expect(bindingMatches(press(), find, "web")).toBe(false);
    expect(() => defineShortcuts({ find: { ...find, hosts: ["web"] } })).toThrow(/find in page\) on \w+ \(web\)/);
    // Nothing else may take it on the desktop.
    expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: { ...bind("Mod+F"), hosts: ["desktop"] } })).toThrow(/find \(Mod\+F/);
  });

  it("checks two bindings against each other only on hosts they share", () => {
    const web: ShortcutBinding = { ...bind("Mod+;"), hosts: ["web"] };
    const desktop: ShortcutBinding = { ...bind("Mod+;"), hosts: ["desktop"] };
    expect(findShortcutConflicts({ web, desktop })).toEqual([]);
    expect(findShortcutConflicts({ web, both: bind("Mod+;") })).toHaveLength(1);
  });

  it("refuses every key in Chrome's published list that a page receives, shifted or not", () => {
    const refused = [
      // Windows and Linux.
      "Alt+Shift+I",
      "Alt+Shift+A",
      "Alt+Shift+T",
      "Alt+Shift+N",
      "Ctrl+Shift+B",
      "Ctrl+Shift+O",
      "Ctrl+Shift+J",
      "Ctrl+Shift+M",
      "Ctrl+Shift+D",
      "Ctrl+Shift+G",
      "Ctrl+Shift+Delete",
      "Ctrl+Shift+PageUp",
      "Ctrl+J",
      "Ctrl+E",
      "F1",
      "F3",
      "F5",
      "F6",
      "F7",
      "F10",
      "F11",
      "F12",
      "Shift+F5",
      "Shift+Esc",
      "Alt+D",
      "Alt+F",
      "Alt+E",
      "Alt+Home",
      "Alt+F4",
      // macOS.
      "Cmd+Shift+B",
      "Cmd+Shift+J",
      "Cmd+Shift+M",
      "Cmd+Shift+D",
      "Cmd+Shift+G",
      "Cmd+Shift+H",
      "Cmd+Shift+I",
      "Cmd+Option+I",
      "Cmd+Option+J",
      "Cmd+Option+B",
      "Cmd+Option+Shift+I",
      "Cmd+G",
      "Cmd+Y",
    ];
    for (const keys of refused) {
      expect(() => defineShortcuts({ ...GLOBAL_SHORTCUTS, other: bind(keys) }), keys).toThrow(/reserved/);
    }
  });

  it("frees browser-chrome keys such as Alt+Shift+I and F6 for desktop-only bindings, not for the web", () => {
    for (const keys of ["F6", "Mod+Shift+B", "Mod+Shift+O", "Mod+E"]) {
      const desktop: ShortcutBinding = { ...bind(keys), hosts: ["desktop"] };
      expect(() => defineShortcuts({ ...BEFORE, other: desktop }), keys).not.toThrow();
      expect(() => defineShortcuts({ ...BEFORE, other: { ...desktop, hosts: ["web"] } }), keys).toThrow(/\(web\)/);
    }
    // Developer tools and next match stay taken in the desktop WebView.
    for (const keys of ["F12", "Mod+Shift+I", "Mod+G", "F5"]) {
      expect(() => defineShortcuts({ other: { ...bind(keys), hosts: ["desktop"] } }), keys).toThrow(/\(desktop\)/);
    }
  });

  it("refuses caret keys on every host unless the binding stands aside while the user types", () => {
    // Option+arrows and Command+arrows move the caret on macOS; Ctrl+arrows do elsewhere.
    for (const keys of ["Alt+Up", "Alt+Shift+Down", "Alt+Left", "Mod+Left", "Mod+Right", "Mod+Shift+Up", "Ctrl+Left", "Ctrl+Home"]) {
      expect(() => defineShortcuts({ other: { ...bind(keys), hosts: ["desktop"] } }), keys).toThrow(/reserved .*text field/);
    }
    for (const keys of ["Alt+Up", "Alt+Down", "Alt+Shift+Up", "Alt+Shift+Down"]) {
      const standsAside: ShortcutBinding = { ...bind(keys), skipWhileTyping: true };
      expect(() => defineShortcuts({ ...BEFORE, other: standsAside }), keys).not.toThrow();
    }
    // Standing aside while typing does not free a key the browser owns everywhere.
    expect(() => defineShortcuts({ other: { ...bind("Mod+Left"), skipWhileTyping: true } })).toThrow(/Chrome|browser: back/);
    expect(() => defineShortcuts({ other: { ...bind("Mod+Left"), skipWhileTyping: true, hosts: ["desktop"] } })).not.toThrow();
  });

  it("reports the planned keys that collide, so each needs a host, a typing guard or another key", () => {
    // Safari's tab overview is Shift-Command-\. The planned inspector key names Shift, and
    // the planned sidebar key ignores an unnamed Shift, so both take it on the macOS web.
    for (const keys of ["Mod+Shift+\\", "Mod+\\"]) {
      expect(() => defineShortcuts({ other: bind(keys) }), keys).toThrow(/Safari tab overview\) on mac \(web\)/);
      expect(() => defineShortcuts({ ...BEFORE, other: { ...bind(keys), hosts: ["desktop"] } }), keys).not.toThrow();
    }
    // Option+Shift+letter types a character in a macOS text field; Chrome also owns Alt+Shift+I.
    for (const keys of ["Alt+Shift+M", "Alt+Shift+S", "Alt+Shift+I"]) {
      expect(() => defineShortcuts({ other: { ...bind(keys), hosts: ["desktop"] } }), keys).toThrow(/special character\) on mac/);
      const guarded: ShortcutBinding = { ...bind(keys), hosts: ["desktop"], skipWhileTyping: true };
      expect(() => defineShortcuts({ ...BEFORE, other: guarded }), keys).not.toThrow();
    }
    expect(() => defineShortcuts({ other: { ...bind("Alt+Shift+I"), skipWhileTyping: true } })).toThrow(/feedback form\) on other \(web\)/);
    expect(() => defineShortcuts({ other: { ...bind("Alt+Shift+M"), skipWhileTyping: true } })).not.toThrow();
  });

  it("reports that Mod+K already fires on Mod+Shift+K, so a quick filter there needs Mod+K tightened first", () => {
    const conflicts = findShortcutConflicts({ ...GLOBAL_SHORTCUTS, filter: bind("Mod+Shift+K") });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.a).toMatch(/^palette/);
    expect(conflicts[0]?.b).toMatch(/^filter/);
  });

  it("opens the side panel on Mod+Shift+Backslash, except in a browser on macOS, and never on the stop key", () => {
    const { inspector, inspectorWeb } = GLOBAL_SHORTCUTS;
    const press = (init = {}) => new KeyboardEvent("keydown", { key: "|", code: "Backslash", ctrlKey: true, shiftKey: true, ...init });
    const on = (host: "web" | "desktop", e = press()) => [inspector, inspectorWeb].some((b) => bindingMatches(e, b, host));
    // The test platform is not macOS.
    expect([on("web"), on("desktop")]).toEqual([true, true]);
    expect(on("web", press({ key: ">", code: "Period" }))).toBe(false);
    onMac();
    const mac = press({ ctrlKey: false, metaKey: true });
    expect([on("web", mac), on("desktop", mac)]).toEqual([false, true]);
  });

  it("filters conversations on Mod+Shift+2, a key nothing else fires on", () => {
    const { filter } = GLOBAL_SHORTCUTS;
    expect(filter.keys).toBe("Mod+Shift+2");
    const press = (init = {}) => new KeyboardEvent("keydown", { key: "@", code: "Digit2", ctrlKey: true, shiftKey: true, ...init });
    for (const host of ["web", "desktop"] as const) {
      expect(bindingMatches(press(), filter, host)).toBe(true);
      // Mod+2 stays the browser's second tab.
      expect(bindingMatches(press({ key: "2", shiftKey: false }), filter, host)).toBe(false);
    }
    const others = Object.entries({ ...GLOBAL_SHORTCUTS, ...COMPOSER_SHORTCUTS }).filter(([id]) => id !== "filter");
    expect(others.filter(([, b]) => bindingMatches(press(), b, "desktop")).map(([id]) => id)).toEqual([]);
  });

  it("refuses zoom in written with Shift, as Chrome and Safari list it (Mod and +)", () => {
    for (const keys of ["Mod+Shift+=", "Mod+Shift+Plus", "Mod+="]) {
      expect(() => defineShortcuts({ other: { ...bind(keys), hosts: ["desktop"] } }), keys).toThrow(/zoom in/);
    }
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

  it("tells Mod+B from Mod+Shift+B, and finds a shifted digit by its key", () => {
    expect(bindingMatches(key({ key: "b", ctrlKey: true }), COMPOSER_SHORTCUTS.bold, "web")).toBe(true);
    expect(bindingMatches(key({ key: "B", ctrlKey: true, shiftKey: true }), COMPOSER_SHORTCUTS.bold, "web")).toBe(false);
    const nine = { key: "(", code: "Digit9", ctrlKey: true, shiftKey: true };
    expect(bindingMatches(key(nine), COMPOSER_SHORTCUTS.quote, "web")).toBe(true);
    expect(bindingMatches(key({ ...nine, shiftKey: false }), COMPOSER_SHORTCUTS.quote, "web")).toBe(false);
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
