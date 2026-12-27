import { describe, expect, it } from "vitest";
import {
  ariaKeyShortcut,
  detectShortcutPlatform,
  formatShortcut,
  matchesShortcut,
  parseShortcut,
  shortcutsCollide,
  spokenShortcut,
} from "./shortcuts";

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
  it("matches arrow keys written as Up/Down/Left/Right or as their event names", () => {
    expect(matchesShortcut(ev("ArrowUp", { altKey: true }), "Alt+Up", "other")).toBe(true);
    expect(matchesShortcut(ev("ArrowLeft", { altKey: true }), "Alt+Left", "mac")).toBe(true);
    expect(matchesShortcut(ev("ArrowLeft", { altKey: true }), "Alt+ArrowLeft", "other")).toBe(true);
    expect(matchesShortcut(ev("ArrowRight", { altKey: true }), "Alt+Left", "other")).toBe(false);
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

describe("shortcutsCollide", () => {
  it("treats the same keys written differently as one shortcut", () => {
    expect(shortcutsCollide("Mod+K", "mod+k", "mac")).toBe(true);
    expect(shortcutsCollide("Cmd+K", "Mod+K", "mac")).toBe(true);
    expect(shortcutsCollide("Esc", "Escape", "other")).toBe(true);
    expect(shortcutsCollide("Option+Up", "Alt+Up", "mac")).toBe(true);
  });

  it("knows Mod is Control off macOS and Command on it", () => {
    expect(shortcutsCollide("Ctrl+X", "Mod+X", "other")).toBe(true);
    expect(shortcutsCollide("Ctrl+X", "Mod+X", "mac")).toBe(false);
  });

  it("treats the short and event names of a key as one key", () => {
    expect(shortcutsCollide("Alt+Left", "Alt+ArrowLeft", "other")).toBe(true);
    expect(shortcutsCollide("Esc", "Escape", "mac")).toBe(true);
    expect(shortcutsCollide("Alt+Left", "Alt+Right", "other")).toBe(false);
  });

  it("follows matchesShortcut: Shift is ignored unless named, so Mod+K also fires on Mod+Shift+K", () => {
    expect(shortcutsCollide("Mod+K", "Mod+Shift+K", "other")).toBe(true);
    expect(matchesShortcut(ev("K", { ctrlKey: true, shiftKey: true }), "Mod+K", "other")).toBe(true);
    expect(shortcutsCollide("Mod+Shift+K", "Mod+Alt+K", "other")).toBe(false);
  });

  it("catches shortcuts that land on the stop chord through the shifted character or the bare key", () => {
    for (const other of ["Mod+Shift+.", "Mod+.", "Mod+>", "Mod+Shift+>"]) {
      expect(shortcutsCollide("Mod+Shift+.", other, "mac")).toBe(true);
      expect(shortcutsCollide("Mod+Shift+.", other, "other")).toBe(true);
    }
    const stopOnMac = { ...ev(">", { metaKey: true, shiftKey: true }), code: "Period" };
    expect(matchesShortcut(stopOnMac, "Mod+>", "mac")).toBe(true);
    expect(matchesShortcut(stopOnMac, "Mod+.", "mac")).toBe(true);
  });

  it("keeps different keys and modifiers apart", () => {
    expect(shortcutsCollide("Mod+Shift+.", "Mod+Shift+,", "other")).toBe(false);
    expect(shortcutsCollide("Mod+Shift+.", "Alt+Shift+.", "other")).toBe(false);
    expect(shortcutsCollide("Mod+Shift+.", "Mod+Shift+\\", "mac")).toBe(false);
    expect(shortcutsCollide("?", "Mod+K", "other")).toBe(false);
    // "1" has no physical-key fallback in matchesShortcut, so "!" does not fire it.
    expect(shortcutsCollide("!", "1", "other")).toBe(false);
    // With Shift named it has one: Shift+9 is the key that types "(".
    expect(shortcutsCollide("Mod+Shift+9", "Mod+(", "other")).toBe(true);
  });

  it("matches a bare symbol to the punctuation key that types it", () => {
    expect(shortcutsCollide("?", "/", "other")).toBe(true);
    expect(shortcutsCollide("?", "Shift+/", "mac")).toBe(true);
  });
});
