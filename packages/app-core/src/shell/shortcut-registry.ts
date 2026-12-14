import { matchesShortcut, parseShortcut, type ShortcutPlatform, shortcutsCollide } from "@dewee/ui";
import { STOP_SHORTCUT } from "./device-control";
import type { shellMessages } from "./messages";

type ShellKey = keyof (typeof shellMessages)["en"];

/**
 * One app-wide keyboard shortcut. Keys are platform-neutral (see `formatShortcut`).
 * Only window-level shortcuts belong here; keys scoped to one widget or focused control
 * (Enter in a list, Esc in a dialog, arrows in a menu) follow that widget's pattern.
 */
export interface ShortcutBinding {
  keys: string;
  /** Cheat-sheet label. */
  label: ShellKey;
  /** Where the listener lives, for reviewers following a conflict report. */
  owner: string;
  /** Not while the user types in a text field (single-key shortcuts such as "?"). */
  skipWhileTyping?: boolean;
  /** Not when an earlier listener already handled the key (`defaultPrevented`). */
  yieldToHandled?: boolean;
}

/** Keys the app must never take: the browser, WebView or the desktop host already own them. */
export interface ReservedShortcut {
  keys: string;
  owner: string;
}

/** The macOS desktop app menu's keys; the host installs the menu, the cheat sheet lists them. */
export const APP_MENU_SHORTCUTS = { settings: "Mod+,", quit: "Mod+Q" } as const;

/**
 * Browser and WebView defaults a page cannot or should not override (close, new and
 * reopen tab or window, reload, address bar, tab switching), plus the macOS desktop app
 * menu's Settings and Quit, which the host installs.
 */
export const RESERVED_SHORTCUTS: readonly ReservedShortcut[] = [
  { keys: "Mod+W", owner: "browser: close tab" },
  { keys: "Mod+T", owner: "browser: new tab" },
  { keys: "Mod+Shift+T", owner: "browser: reopen closed tab" },
  { keys: "Mod+N", owner: "browser: new window" },
  { keys: "Mod+Shift+N", owner: "browser: new private window" },
  { keys: "Mod+R", owner: "browser: reload" },
  { keys: "Mod+L", owner: "browser: address bar" },
  { keys: "Ctrl+Tab", owner: "browser: next tab" },
  { keys: APP_MENU_SHORTCUTS.settings, owner: "desktop app menu (macOS): Settings" },
  { keys: APP_MENU_SHORTCUTS.quit, owner: "desktop app menu (macOS): Quit" },
];

export interface ShortcutConflict {
  a: string;
  b: string;
  platform: ShortcutPlatform;
}

const PLATFORMS: readonly ShortcutPlatform[] = ["mac", "other"];

/**
 * Every pair of entries one key press would fire together, on macOS or elsewhere, judged
 * as `matchesShortcut` judges events (see `shortcutsCollide`). Bindings are checked against
 * each other and against the reserved keys; reserved keys are not checked among themselves.
 * Browsers match Shift exactly, so a binding that names Shift ("Mod+Shift+L") leaves a
 * reserved key without it ("Mod+L") alone; the reverse is still a conflict, because our
 * listener ignores an unnamed Shift and would take the reserved key.
 */
export function findShortcutConflicts(
  bindings: Readonly<Record<string, Pick<ShortcutBinding, "keys" | "owner">>>,
  reserved: readonly ReservedShortcut[] = RESERVED_SHORTCUTS,
): ShortcutConflict[] {
  const shifted = (keys: string) => parseShortcut(keys).modifiers.has("shift");
  const named = Object.entries(bindings).map(([id, b]) => ({ name: `${id} (${b.keys}, ${b.owner})`, keys: b.keys, reserved: false }));
  const fixed = reserved.map((r) => ({ name: `reserved ${r.keys} (${r.owner})`, keys: r.keys, reserved: true }));
  const conflicts: ShortcutConflict[] = [];
  named.forEach((x, i) => {
    for (const y of [...named.slice(i + 1), ...fixed]) {
      if (y.reserved && shifted(x.keys) && !shifted(y.keys)) continue;
      const platform = PLATFORMS.find((p) => shortcutsCollide(x.keys, y.keys, p));
      if (platform) conflicts.push({ a: x.name, b: y.name, platform });
    }
  });
  return conflicts;
}

/** Builds a registry, refusing any set where two shortcuts, or a shortcut and a reserved key, collide. */
export function defineShortcuts<const T extends Record<string, ShortcutBinding>>(
  bindings: T,
  reserved: readonly ReservedShortcut[] = RESERVED_SHORTCUTS,
): Readonly<T> {
  const conflicts = findShortcutConflicts(bindings, reserved);
  if (conflicts.length > 0) {
    throw new Error(`Shortcut conflicts: ${conflicts.map((c) => `${c.a} vs ${c.b} on ${c.platform}`).join("; ")}`);
  }
  return Object.freeze(bindings);
}

/**
 * The app's window-level shortcuts. Add a shortcut here, never as a bare string in a
 * listener, so a new one cannot silently take the emergency stop or a browser key.
 * Note that Mod+K also fires on Mod+Shift+K (Shift is ignored unless named), so a later
 * Mod+Shift+K binding is reported as a conflict until Mod+K's matching is tightened.
 */
export const GLOBAL_SHORTCUTS = defineShortcuts({
  palette: { keys: "Mod+K", label: "scPalette", owner: "shell/app-shell.tsx" },
  help: { keys: "?", label: "scHelp", owner: "shell/app-shell.tsx", skipWhileTyping: true, yieldToHandled: true },
  // The emergency stop. Its listeners stay in device-control.tsx and the computer-use
  // lane, whose capture and defaultPrevented ordering is deliberate; registering it here
  // keeps every other shortcut off its keys.
  stop: { keys: STOP_SHORTCUT, label: "scStop", owner: "shell/device-control.tsx" },
});

/** True when a key event should run this binding, applying its typing and handled-key guards. */
export function bindingMatches(event: KeyboardEvent, binding: ShortcutBinding): boolean {
  if (binding.yieldToHandled && event.defaultPrevented) return false;
  if (binding.skipWhileTyping && isTypingTarget(event.target)) return false;
  return matchesShortcut(event, binding.keys);
}

/** True when a keystroke belongs to text entry, so single-key shortcuts must not fire. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (target as HTMLInputElement).type;
  return !["button", "checkbox", "radio", "range", "reset", "submit", "color", "file", "image"].includes(type);
}
