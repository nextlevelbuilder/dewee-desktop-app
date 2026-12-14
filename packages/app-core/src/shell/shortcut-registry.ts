import { matchesShortcut, parseShortcut, type ShortcutPlatform, shortcutsCollide } from "@dewee/ui";
import type { Platform } from "../runtime";
import { STOP_SHORTCUT } from "./device-control";
import type { shellMessages } from "./messages";

type ShellKey = keyof (typeof shellMessages)["en"];

/** The host a shortcut lives on: the browser or PWA, or the desktop app's WebView. */
export type ShortcutHost = Platform;

const HOSTS: readonly ShortcutHost[] = ["web", "desktop"];
const PLATFORMS: readonly ShortcutPlatform[] = ["mac", "other"];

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
  /** Hosts the shortcut runs on; both when absent. `bindingMatches` refuses it elsewhere. */
  hosts?: readonly ShortcutHost[];
  /** Not while the user types in a text field (single-key shortcuts such as "?"). */
  skipWhileTyping?: boolean;
  /** Not when an earlier listener already handled the key (`defaultPrevented`). */
  yieldToHandled?: boolean;
}

/** A key someone else already owns: the browser, the WebView, the OS or the desktop menu. */
export interface ReservedShortcut {
  keys: string;
  owner: string;
  /** Hosts where the key is taken; both when absent. */
  hosts?: readonly ShortcutHost[];
  /** Platforms where the key is taken; both when absent. */
  platforms?: readonly ShortcutPlatform[];
}

/** The macOS desktop app menu's keys; the host installs the menu, the cheat sheet lists them. */
export const APP_MENU_SHORTCUTS = { settings: "Mod+,", quit: "Mod+Q" } as const;

const WEB = ["web"] as const;
const MAC = ["mac"] as const;
const OTHER = ["other"] as const;

/**
 * Keys the app must not take. Browser entries follow Chrome's published shortcut list
 * (support.google.com/chrome/answer/157179) and Safari's (support.apple.com, "Keyboard
 * shortcuts in Safari on Mac"); desktop entries follow `apps/desktop/src-tauri/src/app_menu.rs`
 * and the platform's standard menu and window keys. The list covers the keys a page is most
 * likely to collide with; it is not every key any browser, extension or OS owns.
 *
 * Keys a browser owns only for its tabs and history (Mod+1..9, Mod+[ and Mod+]) are
 * reserved on the web only, so a desktop-only binding (`hosts: ["desktop"]`) may use them.
 * Reload, find, print, zoom, back and forward stay reserved on the desktop too, because
 * the desktop WebView can act on them as a browser does.
 */
export const RESERVED_SHORTCUTS: readonly ReservedShortcut[] = [
  // Tabs and windows.
  { keys: "Mod+T", owner: "browser: new tab", hosts: WEB },
  { keys: "Mod+Shift+T", owner: "browser: reopen closed tab", hosts: WEB },
  { keys: "Mod+N", owner: "browser: new window", hosts: WEB },
  { keys: "Mod+Shift+N", owner: "browser: new private window", hosts: WEB },
  { keys: "Mod+W", owner: "browser: close tab; desktop: close window" },
  { keys: "Mod+Shift+W", owner: "browser: close window" },
  { keys: "Ctrl+Tab", owner: "browser: next tab", hosts: WEB },
  { keys: "Ctrl+Shift+Tab", owner: "browser: previous tab", hosts: WEB },
  { keys: "Ctrl+PageDown", owner: "browser: next tab", hosts: WEB, platforms: OTHER },
  { keys: "Ctrl+PageUp", owner: "browser: previous tab", hosts: WEB, platforms: OTHER },
  { keys: "Mod+Shift+]", owner: "Safari: next tab", hosts: WEB, platforms: MAC },
  { keys: "Mod+Shift+[", owner: "Safari: previous tab", hosts: WEB, platforms: MAC },
  { keys: "Mod+Alt+Right", owner: "Chrome: next tab", hosts: WEB, platforms: MAC },
  { keys: "Mod+Alt+Left", owner: "Chrome: previous tab", hosts: WEB, platforms: MAC },
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => ({
    keys: `Mod+${n}`,
    owner: n === "9" ? "browser: last tab" : `browser: tab ${n}`,
    hosts: WEB,
  })),
  // History and navigation.
  { keys: "Mod+[", owner: "browser: back", hosts: WEB, platforms: MAC },
  { keys: "Mod+]", owner: "browser: forward", hosts: WEB, platforms: MAC },
  { keys: "Mod+Left", owner: "Chrome: back", hosts: WEB, platforms: MAC },
  { keys: "Mod+Right", owner: "Chrome: forward", hosts: WEB, platforms: MAC },
  { keys: "Alt+Left", owner: "browser and WebView: back", platforms: OTHER },
  { keys: "Alt+Right", owner: "browser and WebView: forward", platforms: OTHER },
  { keys: "Mod+R", owner: "browser and WebView: reload" },
  { keys: "Mod+Shift+R", owner: "browser and WebView: hard reload" },
  { keys: "Mod+L", owner: "browser: address bar", hosts: WEB },
  { keys: "Mod+D", owner: "browser: bookmark page", hosts: WEB },
  { keys: "Mod+H", owner: "browser: history", hosts: WEB, platforms: OTHER },
  { keys: "Mod+Y", owner: "Chrome: history", hosts: WEB, platforms: MAC },
  // Page tools.
  { keys: "Mod+F", owner: "browser and WebView: find in page" },
  { keys: "Mod+P", owner: "browser and WebView: print" },
  { keys: "Mod+=", owner: "browser and WebView: zoom in" },
  { keys: "Mod+-", owner: "browser and WebView: zoom out" },
  { keys: "Mod+0", owner: "browser and WebView: reset zoom" },
  // Text editing, which every text field relies on.
  { keys: "Mod+Z", owner: "text editing: undo" },
  { keys: "Mod+Shift+Z", owner: "text editing: redo" },
  { keys: "Mod+X", owner: "text editing: cut" },
  { keys: "Mod+C", owner: "text editing: copy" },
  { keys: "Mod+V", owner: "text editing: paste" },
  { keys: "Mod+A", owner: "text editing: select all" },
  // macOS application and window keys, in the browser and in the desktop app's menu.
  { keys: "Mod+H", owner: "macOS: hide app", platforms: MAC },
  { keys: "Mod+Alt+H", owner: "macOS: hide others", platforms: MAC },
  { keys: "Mod+M", owner: "macOS: minimize window", platforms: MAC },
  { keys: APP_MENU_SHORTCUTS.settings, owner: "desktop app menu (macOS): Settings", platforms: MAC },
  { keys: APP_MENU_SHORTCUTS.quit, owner: "desktop app menu (macOS): Quit", platforms: MAC },
];

export interface ShortcutConflict {
  a: string;
  b: string;
  platform: ShortcutPlatform;
  host: ShortcutHost;
}

const within = <T>(list: readonly T[] | undefined, all: readonly T[]) => all.filter((x) => !list || list.includes(x));

/**
 * Every pair of entries one key press would fire together, judged as `matchesShortcut`
 * judges events (see `shortcutsCollide`), on each platform (macOS or elsewhere) and host
 * (web or desktop) both entries apply to. Bindings are checked against each other and
 * against the reserved keys; reserved keys are not checked among themselves.
 * Browsers match Shift exactly, so a binding that names Shift ("Mod+Shift+L") leaves a
 * reserved key without it ("Mod+L") alone; that is why every shifted key a browser owns
 * ("Mod+Shift+R", "Mod+Shift+W") is listed on its own. The reverse is still a conflict,
 * because our listener ignores an unnamed Shift and would take the reserved key.
 */
export function findShortcutConflicts(
  bindings: Readonly<Record<string, Pick<ShortcutBinding, "keys" | "owner" | "hosts">>>,
  reserved: readonly ReservedShortcut[] = RESERVED_SHORTCUTS,
): ShortcutConflict[] {
  const shifted = (keys: string) => parseShortcut(keys).modifiers.has("shift");
  const named = Object.entries(bindings).map(([id, b]) => ({
    name: `${id} (${b.keys}, ${b.owner})`,
    keys: b.keys,
    reserved: false,
    hosts: within(b.hosts, HOSTS),
    platforms: PLATFORMS,
  }));
  const fixed = reserved.map((r) => ({
    name: `reserved ${r.keys} (${r.owner})`,
    keys: r.keys,
    reserved: true,
    hosts: within(r.hosts, HOSTS),
    platforms: within(r.platforms, PLATFORMS),
  }));
  const conflicts: ShortcutConflict[] = [];
  named.forEach((x, i) => {
    for (const y of [...named.slice(i + 1), ...fixed]) {
      if (y.reserved && shifted(x.keys) && !shifted(y.keys)) continue;
      const host = x.hosts.find((h) => y.hosts.includes(h));
      const platform = y.platforms.find((p) => shortcutsCollide(x.keys, y.keys, p));
      if (host && platform) conflicts.push({ a: x.name, b: y.name, platform, host });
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
    throw new Error(`Shortcut conflicts: ${conflicts.map((c) => `${c.a} vs ${c.b} on ${c.platform} (${c.host})`).join("; ")}`);
  }
  return Object.freeze(bindings);
}

/**
 * The app's window-level shortcuts. Add a shortcut here, never as a bare string in a
 * listener, so a new one cannot silently take the emergency stop or a reserved key.
 * `defineShortcuts` throws when this module loads if two entries collide. That is
 * deliberate: a conflicting set must never ship, and shortcut-registry.test.ts fails on
 * it first, so the throw is a backstop, not something a user should ever reach.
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
/** True when a key event should run this binding on this host, applying its host, typing and handled-key guards. */
export function bindingMatches(event: KeyboardEvent, binding: ShortcutBinding, host: ShortcutHost): boolean {
  if (binding.hosts && !binding.hosts.includes(host)) return false;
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
