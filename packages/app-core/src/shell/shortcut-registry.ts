import { detectShortcutPlatform, matchesShortcut, parseShortcut, type ShortcutPlatform, shortcutsCollide } from "@dewee/ui";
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
  /** Keyboard layouts it runs on (macOS or elsewhere); both when absent. */
  platforms?: readonly ShortcutPlatform[];
  /** Not while the user types in a text field (single-key shortcuts such as "?"). */
  skipWhileTyping?: boolean;
  /**
   * Not while Shift is held. Shift is otherwise ignored unless the keys name it, so "Mod+B"
   * would also take the browser's Mod+Shift+B.
   */
  exactShift?: true;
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
  /**
   * Taken only inside text fields (caret movement and word deletion), so a binding with
   * `skipWhileTyping` may use it; any other binding would break editing in the composer.
   */
  whileTyping?: true;
}

/** The macOS desktop app menu's keys; the host installs the menu, the cheat sheet lists them. */
export const APP_MENU_SHORTCUTS = { settings: "Mod+,", quit: "Mod+Q" } as const;

const WEB = ["web"] as const;
const MAC = ["mac"] as const;
const OTHER = ["other"] as const;

const browser = (keys: string, owner: string, platforms?: readonly ShortcutPlatform[]): ReservedShortcut => ({
  keys,
  owner: `browser: ${owner}`,
  hosts: WEB,
  ...(platforms ? { platforms } : {}),
});
const typing = (keys: string, owner: string, platforms: readonly ShortcutPlatform[]): ReservedShortcut => ({
  keys,
  owner: `text field: ${owner}`,
  platforms,
  whileTyping: true,
});

/**
 * Keys the app must not take. Browser entries follow every key in Chrome's published
 * shortcut list (support.google.com/chrome/answer/157179, Windows & Linux and Mac) that a
 * page can receive, and every such key in Safari's list (support.apple.com/guide/safari/
 * cpsh003/mac); desktop entries follow `apps/desktop/src-tauri/src/app_menu.rs` and the
 * platform's standard menu, window and text-field keys. Other browsers, extensions,
 * assistive technology and OS keys outside these sources can still collide.
 *
 * Browser keys deliberately left out: Mod+K, the shipped command palette (Chrome's "search
 * from anywhere" yields to a page that handles it); Mod+Shift+L, the composer's link key,
 * which Safari's View menu is reported to use for its sidebar though Apple's list above does
 * not name it (it acts only in the message field, and the sidebar stays in the menu); keys that only act in the address bar
 * or tab strip (Enter combinations, Ctrl+Left/Right on a focused tab); key sequences
 * (Alt+Space then N); and keys widgets own: plain Tab, Space, Home, End, PageUp, PageDown
 * and Esc, and Safari's Option-Tab (Alt+Tab), which moves focus as Tab does.
 *
 * Browser-chrome keys (tabs, history, bookmarks, address bar, menus, F6 and F10 focus
 * cycling, the feedback form) are reserved on the web only, so a desktop-only binding
 * (`hosts: ["desktop"]`) may use them. So is Mod+F: on the desktop it opens the app's own
 * find, which sees the messages of a long conversation that are not drawn. Reload, the other
 * find keys, print, zoom, back, forward and developer tools stay reserved on the desktop too,
 * because the desktop WebView can act on them as a browser does. Caret keys (`whileTyping`) are reserved on both hosts.
 */
export const RESERVED_SHORTCUTS: readonly ReservedShortcut[] = [
  // Tabs and windows.
  browser("Mod+T", "new tab"),
  browser("Mod+Shift+T", "reopen closed tab"),
  browser("Mod+N", "new window"),
  browser("Mod+Shift+N", "new private window"),
  { keys: "Mod+W", owner: "browser: close tab; desktop: close window" },
  { keys: "Mod+Shift+W", owner: "browser: close window" },
  browser("Ctrl+F4", "close tab", OTHER),
  { keys: "Alt+F4", owner: "OS: close window", platforms: OTHER },
  browser("Ctrl+Tab", "next tab"),
  browser("Ctrl+Shift+Tab", "previous tab"),
  browser("Ctrl+PageDown", "next tab", OTHER),
  browser("Ctrl+PageUp", "previous tab", OTHER),
  browser("Ctrl+Shift+PageDown", "move tab right"),
  browser("Ctrl+Shift+PageUp", "move tab left"),
  browser("Mod+Shift+]", "Safari next tab", MAC),
  browser("Mod+Shift+[", "Safari previous tab", MAC),
  browser("Mod+Alt+Right", "next tab", MAC),
  browser("Mod+Alt+Left", "previous tab", MAC),
  browser("Mod+Shift+\\", "Safari tab overview", MAC),
  browser("Ctrl+Mod+1", "Safari bookmarks sidebar", MAC),
  browser("Ctrl+Mod+2", "Safari reading list sidebar", MAC),
  { keys: "Mod+`", owner: "macOS: next window of the app", platforms: MAC },
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => browser(`Mod+${n}`, n === "9" ? "last tab" : `tab ${n}`)),
  browser("Alt+Shift+N", "split view", OTHER),
  browser("Mod+Alt+N", "split view", MAC),
  browser("F11", "full screen", OTHER),
  // History and navigation.
  browser("Mod+[", "back", MAC),
  browser("Mod+]", "forward", MAC),
  browser("Mod+Left", "back", MAC),
  browser("Mod+Right", "forward", MAC),
  { keys: "Alt+Left", owner: "browser and WebView: back", platforms: OTHER },
  { keys: "Alt+Right", owner: "browser and WebView: forward", platforms: OTHER },
  browser("Alt+Home", "home page", OTHER),
  browser("Mod+Shift+H", "home page", MAC),
  { keys: "Mod+R", owner: "browser and WebView: reload" },
  { keys: "Mod+Shift+R", owner: "browser and WebView: hard reload" },
  { keys: "F5", owner: "browser and WebView: reload", platforms: OTHER },
  { keys: "Shift+F5", owner: "browser and WebView: hard reload", platforms: OTHER },
  { keys: "Ctrl+F5", owner: "browser: address bar; WebView: hard reload" },
  browser("Mod+L", "address bar"),
  browser("Alt+D", "address bar", OTHER),
  browser("F6", "cycle address bar, toolbars and page", OTHER),
  browser("Mod+E", "search from the page"),
  browser("Mod+Alt+F", "search the web", MAC),
  // Bookmarks, history, downloads and other browser pages.
  browser("Mod+D", "bookmark page"),
  browser("Mod+Shift+D", "bookmark all tabs"),
  browser("Mod+Shift+B", "bookmarks bar"),
  browser("Mod+Shift+O", "bookmarks manager", OTHER),
  browser("Mod+Alt+B", "bookmarks manager", MAC),
  browser("Mod+H", "history", OTHER),
  browser("Mod+Y", "history", MAC),
  browser("Mod+J", "downloads", OTHER),
  browser("Mod+Shift+J", "downloads", MAC),
  browser("Mod+Shift+Delete", "clear browsing data"),
  browser("Mod+Shift+M", "switch profile"),
  browser("Shift+Esc", "task manager", OTHER),
  browser("F1", "help", OTHER),
  // Browser menus, toolbars and dialogs.
  browser("Alt+F", "Chrome menu", OTHER),
  browser("Alt+E", "Chrome menu", OTHER),
  browser("F10", "focus toolbar", OTHER),
  browser("Alt+Shift+T", "focus toolbar", OTHER),
  browser("Alt+Shift+A", "focus inactive dialog", OTHER),
  browser("Mod+Alt+Shift+A", "focus inactive dialog", MAC),
  browser("Alt+Shift+I", "feedback form", OTHER),
  browser("Mod+Alt+Shift+I", "feedback form", MAC),
  browser("Mod+Shift+I", "email page link", MAC),
  browser("Mod+Alt+Up", "cycle toolbars and dialogs", MAC),
  browser("Mod+Alt+Down", "cycle toolbars and dialogs", MAC),
  browser("Ctrl+F2", "menu bar", MAC),
  browser("Ctrl+F6", "focus page", OTHER),
  browser("F7", "caret browsing"),
  // Page tools.
  browser("Mod+F", "find in page"),
  { keys: "F3", owner: "browser and WebView: find in page", platforms: OTHER },
  { keys: "Mod+G", owner: "browser and WebView: next find match" },
  { keys: "Mod+Shift+G", owner: "browser and WebView: previous find match" },
  { keys: "Mod+P", owner: "browser and WebView: print" },
  browser("Mod+Alt+P", "page setup", MAC),
  browser("Mod+S", "save page"),
  browser("Mod+O", "open file"),
  browser("Mod+U", "view source", OTHER),
  browser("Mod+Alt+U", "view source", MAC),
  { keys: "Mod+=", owner: "browser and WebView: zoom in" },
  // Chrome and Safari list zoom in as Mod and "+", which is Shift+= on the US layout.
  { keys: "Mod+Shift+=", owner: "browser and WebView: zoom in" },
  { keys: "Mod+-", owner: "browser and WebView: zoom out" },
  { keys: "Mod+0", owner: "browser and WebView: reset zoom" },
  // Developer tools, which a desktop build with them enabled also opens.
  { keys: "F12", owner: "browser and WebView: developer tools", platforms: OTHER },
  { keys: "Mod+Shift+I", owner: "browser and WebView: developer tools", platforms: OTHER },
  { keys: "Mod+Shift+J", owner: "browser and WebView: console", platforms: OTHER },
  { keys: "Mod+Shift+C", owner: "browser and WebView: inspect element", platforms: OTHER },
  { keys: "Mod+Alt+I", owner: "browser and WebView: developer tools", platforms: MAC },
  { keys: "Mod+Alt+J", owner: "browser and WebView: console", platforms: MAC },
  { keys: "Mod+Alt+C", owner: "browser and WebView: inspect element", platforms: MAC },
  // Text editing, which every text field relies on.
  { keys: "Mod+Z", owner: "text editing: undo" },
  { keys: "Mod+Shift+Z", owner: "text editing: redo" },
  { keys: "Mod+X", owner: "text editing: cut" },
  { keys: "Mod+C", owner: "text editing: copy" },
  { keys: "Mod+V", owner: "text editing: paste" },
  { keys: "Mod+A", owner: "text editing: select all" },
  // Caret movement and selection inside text fields, on the web and the desktop.
  ...["Left", "Right", "Up", "Down"].flatMap((k) => [
    typing(`Alt+${k}`, "move by word or paragraph", MAC),
    typing(`Alt+Shift+${k}`, "select by word or paragraph", MAC),
    typing(`Mod+${k}`, "move to line or text start or end", MAC),
    typing(`Mod+Shift+${k}`, "select to line or text start or end", MAC),
  ]),
  typing("Alt+Backspace", "delete word", MAC),
  // Option and Option+Shift with a letter or digit type a special character on macOS.
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    .split("")
    .flatMap((k) => [typing(`Alt+${k}`, "types a special character", MAC), typing(`Alt+Shift+${k}`, "types a special character", MAC)]),
  typing("Mod+Backspace", "delete to line start", MAC),
  ...["Left", "Right"].flatMap((k) => [typing(`Ctrl+${k}`, "move by word", OTHER), typing(`Ctrl+Shift+${k}`, "select by word", OTHER)]),
  ...["Home", "End"].flatMap((k) => [
    typing(`Ctrl+${k}`, "move to text start or end", OTHER),
    typing(`Ctrl+Shift+${k}`, "select to text start or end", OTHER),
  ]),
  typing("Ctrl+Backspace", "delete word", OTHER),
  typing("Ctrl+Delete", "delete next word", OTHER),
  // macOS application and window keys, in the browser and in the desktop app's menu.
  { keys: "Mod+H", owner: "macOS: hide app", platforms: MAC },
  { keys: "Mod+Alt+H", owner: "macOS: hide others", platforms: MAC },
  { keys: "Mod+M", owner: "macOS: minimize window", platforms: MAC },
  { keys: "Ctrl+Mod+F", owner: "macOS: full screen", platforms: MAC },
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
 * reserved key without it ("Mod+L") alone. So a shifted key someone owns must be listed
 * on its own ("Mod+Shift+R", "Alt+Shift+I"); `RESERVED_SHORTCUTS` does so for every
 * shifted key in the sources it cites. The reverse is still a conflict, because our
 * listener ignores an unnamed Shift and would take the reserved key.
 * A reserved key marked `whileTyping` does not conflict with a `skipWhileTyping` binding, nor
 * a binding with `exactShift` with the same key that names Shift.
 */
export function findShortcutConflicts(
  bindings: Readonly<Record<string, Pick<ShortcutBinding, "keys" | "owner" | "hosts" | "platforms" | "skipWhileTyping" | "exactShift">>>,
  reserved: readonly ReservedShortcut[] = RESERVED_SHORTCUTS,
): ShortcutConflict[] {
  const shifted = (keys: string) => parseShortcut(keys).modifiers.has("shift");
  const named = Object.entries(bindings).map(([id, b]) => ({
    name: `${id} (${b.keys}, ${b.owner})`,
    keys: b.keys,
    reserved: false,
    typing: b.skipWhileTyping === true,
    unshifted: b.exactShift === true,
    hosts: within(b.hosts, HOSTS),
    platforms: within(b.platforms, PLATFORMS),
  }));
  const fixed = reserved.map((r) => ({
    name: `reserved ${r.keys} (${r.owner})`,
    keys: r.keys,
    reserved: true,
    typing: r.whileTyping === true,
    unshifted: false,
    hosts: within(r.hosts, HOSTS),
    platforms: within(r.platforms, PLATFORMS),
  }));
  const conflicts: ShortcutConflict[] = [];
  named.forEach((x, i) => {
    for (const y of [...named.slice(i + 1), ...fixed]) {
      if (y.reserved && shifted(x.keys) && !shifted(y.keys)) continue;
      if ((x.unshifted && shifted(y.keys)) || (y.unshifted && shifted(x.keys))) continue;
      // A key taken only inside text fields is free for a binding that stands aside there.
      if (y.reserved && y.typing && x.typing) continue;
      const host = x.hosts.find((h) => y.hosts.includes(h));
      const platform = y.platforms.find((p) => x.platforms.includes(p) && shortcutsCollide(x.keys, y.keys, p));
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
 * Mod+Shift+K binding is reported as a conflict until Mod+K's matching is tightened. Edge
 * (duplicate tab) and Firefox (web console) use that key too, though neither browser's list
 * is in RESERVED_SHORTCUTS, so the conversation filter is on Mod+Shift+2. (Mod+Shift+1 would
 * take Mod+1 from desktop-only bindings; macOS takes screenshots on Mod+Shift+3 to 6.)
 */
export const GLOBAL_SHORTCUTS = defineShortcuts({
  palette: { keys: "Mod+K", label: "scPalette", owner: "shell/app-shell.tsx" },
  help: { keys: "?", label: "scHelp", owner: "shell/app-shell.tsx", skipWhileTyping: true, yieldToHandled: true },
  // Desktop only: in a browser the key stays with the browser's find in page.
  find: {
    keys: "Mod+F",
    label: "scFind",
    owner: "features/conversation/find-in-conversation.tsx",
    hosts: ["desktop"],
    exactShift: true,
    yieldToHandled: true,
  },
  filter: {
    keys: "Mod+Shift+2",
    label: "scFilter",
    owner: "features/conversation/sidebar-filter.tsx",
    yieldToHandled: true,
  },
  // The side panel. Safari on macOS keeps this key for its tab overview, so a browser there
  // has only the panel's buttons.
  inspector: {
    keys: "Mod+Shift+\\",
    label: "scPanel",
    owner: "features/conversation/inspector.tsx",
    hosts: ["desktop"],
    yieldToHandled: true,
  },
  inspectorWeb: {
    keys: "Mod+Shift+\\",
    label: "scPanel",
    owner: "features/conversation/inspector.tsx",
    hosts: ["web"],
    platforms: ["other"],
    yieldToHandled: true,
  },
  // Exact Shift, or it would also take the Safari tab overview and the side panel's key.
  sidebar: { keys: "Mod+\\", exactShift: true, label: "scSidebar", owner: "features/conversation/list-keys.ts", yieldToHandled: true },
  // Moving through the conversation list. On macOS, Option+arrows move the caret, so there
  // these stand aside while the person types.
  previous: {
    keys: "Alt+Up",
    exactShift: true,
    label: "scPrevious",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["other"],
  },
  previousMac: {
    keys: "Alt+Up",
    exactShift: true,
    label: "scPrevious",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["mac"],
    skipWhileTyping: true,
  },
  next: {
    keys: "Alt+Down",
    exactShift: true,
    label: "scNext",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["other"],
  },
  nextMac: {
    keys: "Alt+Down",
    exactShift: true,
    label: "scNext",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["mac"],
    skipWhileTyping: true,
  },
  previousUnread: {
    keys: "Alt+Shift+Up",
    label: "scPreviousUnread",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["other"],
  },
  previousUnreadMac: {
    keys: "Alt+Shift+Up",
    label: "scPreviousUnread",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["mac"],
    skipWhileTyping: true,
  },
  nextUnread: {
    keys: "Alt+Shift+Down",
    label: "scNextUnread",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["other"],
  },
  nextUnreadMac: {
    keys: "Alt+Shift+Down",
    label: "scNextUnread",
    owner: "features/conversation/list-keys.ts",
    yieldToHandled: true,
    platforms: ["mac"],
    skipWhileTyping: true,
  },
  // Browser-chrome keys, so the desktop app only.
  inbox: {
    keys: "Alt+Shift+I",
    label: "scInbox",
    owner: "shell/navigation-shortcuts.ts",
    hosts: ["desktop"],
    skipWhileTyping: true,
    yieldToHandled: true,
  },
  historyBack: { keys: "Mod+[", label: "scBack", owner: "shell/navigation-shortcuts.ts", hosts: ["desktop"], yieldToHandled: true },
  historyForward: { keys: "Mod+]", label: "scForward", owner: "shell/navigation-shortcuts.ts", hosts: ["desktop"], yieldToHandled: true },
  region: { keys: "F6", label: "scRegion", owner: "shell/navigation-shortcuts.ts", hosts: ["desktop"], yieldToHandled: true },
  // The emergency stop. Its listeners stay in device-control.tsx and the computer-use
  // lane, whose capture and defaultPrevented ordering is deliberate; registering it here
  // keeps every other shortcut off its keys.
  stop: { keys: STOP_SHORTCUT, label: "scStop", owner: "shell/device-control.tsx" },
});

/**
 * Mod+1 to Mod+9 pick a workspace in the desktop app (a browser keeps them for its tabs). Exact
 * Shift, so the composer's list and quote keys stay its own.
 */
export const WORKSPACE_SHORTCUTS: readonly ShortcutBinding[] = ["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => ({
  keys: `Mod+${n}`,
  label: "scWorkspace",
  owner: "shell/navigation-shortcuts.ts",
  hosts: ["desktop"],
  exactShift: true,
  yieldToHandled: true,
}));

/**
 * The message composer's format keys. They act only while its text field has focus (the
 * composer listens on the field), yet are checked here, with the global shortcuts, because
 * those and the browser's own keys still fire there. Inline code is not on Mod+E, which
 * browsers keep for search, and code blocks have no key: Mod+Alt+C opens developer tools
 * on macOS and is AltGr+C on Windows.
 */
export const COMPOSER_SHORTCUTS = {
  bold: { keys: "Mod+B", label: "scBold", owner: "features/conversation/composer.tsx", exactShift: true },
  italic: { keys: "Mod+I", label: "scItalic", owner: "features/conversation/composer.tsx", exactShift: true },
  strike: { keys: "Mod+Shift+X", label: "scStrike", owner: "features/conversation/composer.tsx" },
  code: { keys: "Mod+Shift+E", label: "scCode", owner: "features/conversation/composer.tsx" },
  link: { keys: "Mod+Shift+L", label: "scLink", owner: "features/conversation/composer.tsx" },
  numbers: { keys: "Mod+Shift+7", label: "scNumbers", owner: "features/conversation/composer.tsx" },
  bullets: { keys: "Mod+Shift+8", label: "scBullets", owner: "features/conversation/composer.tsx" },
  quote: { keys: "Mod+Shift+9", label: "scQuote", owner: "features/conversation/composer.tsx" },
} as const satisfies Record<string, ShortcutBinding>;
defineShortcuts({
  ...GLOBAL_SHORTCUTS,
  ...COMPOSER_SHORTCUTS,
  ...Object.fromEntries(WORKSPACE_SHORTCUTS.map((b) => [`workspace ${b.keys}`, b])),
});

/** True when a key event should run this binding on this host, applying its host, Shift, typing and handled-key guards. */
export function bindingMatches(event: KeyboardEvent, binding: ShortcutBinding, host: ShortcutHost): boolean {
  if (binding.hosts && !binding.hosts.includes(host)) return false;
  if (binding.platforms && !binding.platforms.includes(detectShortcutPlatform())) return false;
  if (binding.exactShift && event.shiftKey) return false;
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
