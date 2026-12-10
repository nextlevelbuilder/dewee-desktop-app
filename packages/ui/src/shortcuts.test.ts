import { describe, expect, it } from "vitest";
import { ariaKeyShortcut, detectShortcutPlatform, formatShortcut, matchesShortcut, parseShortcut, spokenShortcut } from "./shortcuts";

const ev = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe("formatShortcut", () => {
  it("uses macOS glyphs without separators on mac", () => {
    expect(formatShortcut("Mod+K", "mac")).toBe("⌘K");
    expect(formatShortcut("Mod+Shift+.", "mac")).toBe("⇧⌘.");
    expect(formatShortcut("Ctrl+C", "mac")).toBe("⌃C");
    expect(formatShortcut("Mod+Enter", "mac")).toBe("⌘↵");
    expect(formatShortcut("Alt+Enter", "mac")).toBe("⌥↵");
  });

  it("uses Ctrl/Alt/Shift names joined with + elsewhere", () => {
    expect(formatShortcut("Mod+K", "other")).toBe("Ctrl+K");
    expect(formatShortcut("Mod+Shift+.", "other")).toBe("Ctrl+Shift+.");
    expect(formatShortcut("Mod+Enter", "other")).toBe("Ctrl+Enter");
    expect(formatShortcut("Ctrl+Mod+K", "other")).toBe("Ctrl+K");
    expect(formatShortcut("Escape", "other")).toBe("Esc");
    expect(formatShortcut("?", "other")).toBe("?");
  });

  it("rejects unknown modifiers and empty keys", () => {
    expect(() => parseShortcut("Hyper+K")).toThrow(/Unknown modifier/);
    expect(() => parseShortcut("Mod+")).toThrow(/no key/);
    expect(parseShortcut("Mod+Plus").key).toBe("+");
  });
});

describe("detectShortcutPlatform", () => {
  it("recognises Apple platforms", () => {
    expect(detectShortcutPlatform({ platform: "MacIntel" })).toBe("mac");
    expect(detectShortcutPlatform({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" })).toBe("mac");
    expect(detectShortcutPlatform({ userAgentData: { platform: "macOS" } })).toBe("mac");
  });
  it("treats Windows, Linux, Android and unknown as other", () => {
    expect(detectShortcutPlatform({ platform: "Win32" })).toBe("other");
    expect(detectShortcutPlatform({ platform: "Linux x86_64" })).toBe("other");
    expect(detectShortcutPlatform(undefined)).toBe("other");
  });
});

describe("matchesShortcut", () => {
  it("maps Mod to Command on mac and Control elsewhere", () => {
    expect(matchesShortcut(ev("k", { metaKey: true }), "Mod+K", "mac")).toBe(true);
    expect(matchesShortcut(ev("k", { ctrlKey: true }), "Mod+K", "mac")).toBe(false);
    expect(matchesShortcut(ev("K", { ctrlKey: true }), "Mod+K", "other")).toBe(true);
    expect(matchesShortcut(ev("k", { metaKey: true }), "Mod+K", "other")).toBe(false);
  });
  it("requires named modifiers and refuses extra ones", () => {
    expect(matchesShortcut(ev("k", { ctrlKey: true, altKey: true }), "Mod+K", "other")).toBe(false);
    expect(matchesShortcut(ev(".", { ctrlKey: true }), "Mod+Shift+.", "other")).toBe(false);
    expect(matchesShortcut(ev(".", { ctrlKey: true, shiftKey: true }), "Mod+Shift+.", "other")).toBe(true);
    // Shift turns "." into ">" on many layouts; the physical key still matches.
    expect(matchesShortcut({ ...ev(">", { metaKey: true, shiftKey: true }), code: "Period" }, "Mod+Shift+.", "mac")).toBe(true);
  });
  it("matches symbol keys regardless of the shift needed to type them", () => {
    expect(matchesShortcut(ev("?", { shiftKey: true }), "?", "other")).toBe(true);
    expect(matchesShortcut(ev("?", { ctrlKey: true, shiftKey: true }), "?", "other")).toBe(false);
    expect(matchesShortcut(ev("Escape"), "Esc", "mac")).toBe(true);
  });
});

describe("ariaKeyShortcut", () => {
  it("names Command as Meta on mac and Control elsewhere", () => {
    expect(ariaKeyShortcut("Mod+K", "mac")).toBe("Meta+K");
    expect(ariaKeyShortcut("Mod+K", "other")).toBe("Control+K");
    expect(ariaKeyShortcut("Mod+Shift+.", "mac")).toBe("Meta+Shift+.");
    expect(ariaKeyShortcut("Mod+Shift+.", "other")).toBe("Control+Shift+.");
  });
  it("keeps the Control key Control on mac and names it once elsewhere", () => {
    expect(ariaKeyShortcut("Ctrl+C", "mac")).toBe("Control+C");
    expect(ariaKeyShortcut("Ctrl+Mod+K", "other")).toBe("Control+K");
    expect(ariaKeyShortcut("Ctrl+Mod+K", "mac")).toBe("Meta+Control+K");
  });
  it("uses KeyboardEvent key names", () => {
    expect(ariaKeyShortcut("Esc", "other")).toBe("Escape");
    expect(ariaKeyShortcut("Mod+Enter", "mac")).toBe("Meta+Enter");
    expect(ariaKeyShortcut("Up", "other")).toBe("ArrowUp");
  });
  it("names the key that types a shifted character, never the character", () => {
    expect(ariaKeyShortcut("?", "other")).toBe("Shift+/");
    expect(ariaKeyShortcut("Shift+?", "mac")).toBe("Shift+/");
    expect(ariaKeyShortcut("Alt+Shift+?", "other")).toBe("Alt+Shift+/");
    expect(ariaKeyShortcut("Mod+%", "mac")).toBe("Meta+Shift+5");
    expect(ariaKeyShortcut("Mod+>", "other")).toBe("Control+Shift+.");
  });
  it("writes plus as the US key that types it, and the space bar as Space", () => {
    expect(ariaKeyShortcut("Mod+Plus", "mac")).toBe("Meta+Shift+=");
    expect(ariaKeyShortcut("Mod+Plus", "other")).toBe("Control+Shift+=");
    expect(ariaKeyShortcut("Mod+Shift+Plus", "other")).toBe("Control+Shift+=");
    expect(ariaKeyShortcut("Mod+=", "other")).toBe("Control+=");
    expect(ariaKeyShortcut("Shift+Space", "other")).toBe("Shift+Space");
  });
});

describe("spokenShortcut", () => {
  it("uses spoken macOS key names instead of glyphs", () => {
    expect(spokenShortcut("Shift+Enter", "mac")).toBe("Shift+Return");
    expect(spokenShortcut("Mod+Shift+.", "mac")).toBe("Shift+Command+.");
    expect(spokenShortcut("Ctrl+C", "mac")).toBe("Control+C");
    expect(spokenShortcut("Alt+Up", "mac")).toBe("Option+Up Arrow");
    expect(spokenShortcut("Mod+Plus", "mac")).toBe("Command+Plus");
  });
  it("reads like the label elsewhere, with arrows in words", () => {
    expect(spokenShortcut("Shift+Enter", "other")).toBe("Shift+Enter");
    expect(spokenShortcut("Mod+Shift+.", "other")).toBe("Ctrl+Shift+.");
    expect(spokenShortcut("Ctrl+Mod+K", "other")).toBe("Ctrl+K");
    expect(spokenShortcut("Down", "other")).toBe("Down Arrow");
    expect(spokenShortcut("Esc", "other")).toBe("Esc");
  });
});
