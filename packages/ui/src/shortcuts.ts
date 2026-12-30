/**
 * One keyboard-shortcut formatter for every surface. Shortcuts are written once in a
 * platform-neutral form ("Mod+K", "Mod+Shift+.", "Alt+Enter", "?") and rendered with
 * macOS glyphs (⌘ ⌥ ⇧ ⌃) on Apple platforms and Ctrl/Alt/Shift names elsewhere.
 * `Mod` is Command on macOS and Control everywhere else.
 */
export type ShortcutPlatform = "mac" | "other";

interface NavigatorLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

export function detectShortcutPlatform(nav: NavigatorLike | undefined = globalThis.navigator): ShortcutPlatform {
  const p = `${nav?.userAgentData?.platform ?? ""} ${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`.toLowerCase();
  return /mac|iphone|ipad|ipod/.test(p) ? "mac" : "other";
}

type Modifier = "mod" | "ctrl" | "alt" | "shift";
const MODIFIERS: Record<string, Modifier> = {
  mod: "mod",
  cmd: "mod",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
};
/** Apple orders ⌃⌥⇧⌘; Windows and Linux order Ctrl, Alt, Shift. */
const ORDER: Record<ShortcutPlatform, Modifier[]> = { mac: ["ctrl", "alt", "shift", "mod"], other: ["mod", "ctrl", "alt", "shift"] };

const GLYPH: Record<ShortcutPlatform, Record<Modifier, string>> = {
  mac: { mod: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" },
  other: { mod: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift" },
};
const KEY_GLYPH: Record<ShortcutPlatform, Record<string, string>> = {
  mac: { enter: "↵", escape: "Esc", esc: "Esc", backspace: "⌫", tab: "⇥", up: "↑", down: "↓", left: "←", right: "→", space: "Space" },
  other: {
    enter: "Enter",
    escape: "Esc",
    esc: "Esc",
    backspace: "Backspace",
    tab: "Tab",
    up: "↑",
    down: "↓",
    left: "←",
    right: "→",
    space: "Space",
  },
};

interface ParsedShortcut {
  modifiers: Set<Modifier>;
  key: string;
}

/** Parse "Mod+Shift+K"; the last segment is the key ("+" itself is written "Plus"). */
export function parseShortcut(shortcut: string): ParsedShortcut {
  const parts = shortcut.split("+").map((s) => s.trim());
  const rawKey = parts.pop() ?? "";
  const modifiers = new Set<Modifier>();
  for (const p of parts) {
    const m = MODIFIERS[p.toLowerCase()];
    if (!m) throw new Error(`Unknown modifier "${p}" in shortcut "${shortcut}"`);
    modifiers.add(m);
  }
  const key = rawKey.toLowerCase() === "plus" ? "+" : rawKey;
  if (!key) throw new Error(`Shortcut "${shortcut}" has no key`);
  return { modifiers, key };
}

function keyText(key: string, platform: ShortcutPlatform): string {
  return KEY_GLYPH[platform][key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key);
}

/** Visible form: "⌘K" / "⌘⇧." on macOS, "Ctrl+K" / "Ctrl+Shift+." elsewhere. */
export function formatShortcut(shortcut: string, platform: ShortcutPlatform = detectShortcutPlatform()): string {
  const { modifiers, key } = parseShortcut(shortcut);
  const mods = ORDER[platform].filter((m) => modifiers.has(m)).map((m) => GLYPH[platform][m]);
  // On non-mac platforms Mod and Ctrl are the same key; show it once.
  const unique = [...new Set(mods)];
  const parts = [...unique, keyText(key, platform)];
  return platform === "mac" ? parts.join("") : parts.join("+");
}

/**
 * WAI-ARIA 1.2 names for `aria-keyshortcuts`: modifiers and named keys as UI Events
 * KeyboardEvent key values, and "Space" for the space bar. ("Plus" names a plus key that
 * types "+" unmodified; on the US layout "+" is Shift+=, so SHIFTED below handles it.)
 */
const ARIA_MODIFIER: Record<Modifier, string> = { mod: "Control", ctrl: "Control", alt: "Alt", shift: "Shift" };
const ARIA_KEY: Record<string, string> = {
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  backspace: "Backspace",
  tab: "Tab",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  space: "Space",
};
/**
 * Characters typed with Shift on a US layout, and the key that types them. ARIA names the
 * key pressed, not the character it makes: "?" is "Shift+/", never "?" or "Shift+?".
 */
const SHIFTED: Record<string, string> = {
  "~": "`",
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  _: "-",
  "+": "=",
  "{": "[",
  "}": "]",
  "|": "\\",
  ":": ";",
  '"': "'",
  "<": ",",
  ">": ".",
  "?": "/",
};

/**
 * `aria-keyshortcuts` value for the same shortcut the label shows: "Meta+K" on macOS,
 * "Control+K" elsewhere, so assistive technology announces the keys this platform uses.
 */
export function ariaKeyShortcut(shortcut: string, platform: ShortcutPlatform = detectShortcutPlatform()): string {
  const { modifiers, key } = parseShortcut(shortcut);
  const unshifted = SHIFTED[key];
  const mods = new Set(modifiers);
  if (unshifted !== undefined) mods.add("shift");
  const names = ORDER.other.filter((m) => mods.has(m)).map((m) => (m === "mod" && platform === "mac" ? "Meta" : ARIA_MODIFIER[m]));
  const k = unshifted ?? key;
  const named = ARIA_KEY[k.toLowerCase()] ?? (k.length === 1 ? k.toUpperCase() : k);
  return [...new Set(names), named].join("+");
}

/** Spoken key names for screen-reader text, where glyphs such as ⌘ or ↵ may be read oddly or not at all. */
const SPOKEN_MODIFIER: Record<ShortcutPlatform, Record<Modifier, string>> = {
  mac: { mod: "Command", ctrl: "Control", alt: "Option", shift: "Shift" },
  other: { mod: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift" },
};
const SPOKEN_KEY: Record<ShortcutPlatform, Record<string, string>> = {
  mac: {
    enter: "Return",
    escape: "Escape",
    esc: "Escape",
    backspace: "Delete",
    tab: "Tab",
    up: "Up Arrow",
    down: "Down Arrow",
    left: "Left Arrow",
    right: "Right Arrow",
    space: "Space",
    "+": "Plus",
  },
  other: {
    enter: "Enter",
    escape: "Esc",
    esc: "Esc",
    backspace: "Backspace",
    tab: "Tab",
    up: "Up Arrow",
    down: "Down Arrow",
    left: "Left Arrow",
    right: "Right Arrow",
    space: "Space",
    "+": "Plus",
  },
};

/**
 * Screen-reader form of a shortcut, in words: "Shift+Command+." and "Shift+Return" on
 * macOS, "Ctrl+Shift+." and "Shift+Enter" elsewhere. Visible labels use `formatShortcut`.
 */
export function spokenShortcut(shortcut: string, platform: ShortcutPlatform = detectShortcutPlatform()): string {
  const { modifiers, key } = parseShortcut(shortcut);
  const mods = ORDER[platform].filter((m) => modifiers.has(m)).map((m) => SPOKEN_MODIFIER[platform][m]);
  const named = SPOKEN_KEY[platform][key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key);
  return [...new Set(mods), named].join("+");
}

const PUNCTUATION_CODE: Record<string, string> = {
  ".": "Period",
  ",": "Comma",
  "/": "Slash",
  ";": "Semicolon",
  "-": "Minus",
  "=": "Equal",
  "[": "BracketLeft",
  "]": "BracketRight",
  "\\": "Backslash",
};

/**
 * The physical key a shortcut also matches by: punctuation always, a digit only when the
 * shortcut names Shift, as Shift+9 types "(" and never "9" on most layouts.
 */
function physicalCode({ modifiers, key }: ParsedShortcut): string | undefined {
  const k = key.toLowerCase();
  return PUNCTUATION_CODE[k] ?? (modifiers.has("shift") && /^\d$/.test(k) ? `Digit${k}` : undefined);
}

interface KeyEventLike {
  key: string;
  /** Physical key; used where `key` changes with Shift (Shift+. gives ">"), see `physicalCode`. */
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * True when a keyboard event matches the shortcut on this platform. Shift is only
 * compared when the shortcut names it, so symbol keys such as "?" match however the
 * keyboard layout produces them.
 */
export function matchesShortcut(event: KeyEventLike, shortcut: string, platform: ShortcutPlatform = detectShortcutPlatform()): boolean {
  const parsed = parseShortcut(shortcut);
  const { modifiers, key } = parsed;
  const wantMeta = platform === "mac" && modifiers.has("mod");
  const wantCtrl = modifiers.has("ctrl") || (platform === "other" && modifiers.has("mod"));
  if (event.metaKey !== wantMeta || event.ctrlKey !== wantCtrl || event.altKey !== modifiers.has("alt")) return false;
  if (modifiers.has("shift") && !event.shiftKey) return false;
  const k = eventKeyName(key);
  const ek = event.key.toLowerCase();
  const code = physicalCode(parsed);
  return ek === k || (code !== undefined && event.code === code);
}

/**
 * Shortcut key names that differ from the `KeyboardEvent.key` value they stand for, lowercased:
 * "Esc" is "Escape" and "Up" is "ArrowUp", so both spellings match the same key press.
 */
const KEY_EVENT_NAME: Record<string, string> = {
  esc: "escape",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
};

/** The lowercased `KeyboardEvent.key` a shortcut's key stands for. */
function eventKeyName(key: string): string {
  const k = key.toLowerCase();
  return KEY_EVENT_NAME[k] ?? k;
}

/** The Command, Control and Alt state a shortcut demands on this platform, as `matchesShortcut` reads it. */
function chordShape(shortcut: string, platform: ShortcutPlatform) {
  const { modifiers, key } = parseShortcut(shortcut);
  return {
    meta: platform === "mac" && modifiers.has("mod"),
    ctrl: modifiers.has("ctrl") || (platform === "other" && modifiers.has("mod")),
    alt: modifiers.has("alt"),
    key: eventKeyName(key),
  };
}

/**
 * True when one key press on this platform would fire both shortcuts under `matchesShortcut`.
 * That is stricter than comparing strings: Shift is only checked when a shortcut names it,
 * so "Mod+K" also fires on Mod+Shift+K; punctuation also matches by physical key, so
 * "Mod+>" fires on the "Mod+Shift+." chord; "Ctrl+X" and "Mod+X" are the same keys off
 * macOS; "Esc" and "Escape", "Left" and "ArrowLeft" are one key.
 */
export function shortcutsCollide(a: string, b: string, platform: ShortcutPlatform): boolean {
  const x = chordShape(a, platform);
  const y = chordShape(b, platform);
  if (x.meta !== y.meta || x.ctrl !== y.ctrl || x.alt !== y.alt) return false;
  if (x.key === y.key) return true;
  // A shortcut on unshifted punctuation (or on Shift and a digit) also matches its physical key, which types the
  // shifted character too: "." matches a key event of ">" on the Period key.
  const base = (k: string) => SHIFTED[k] ?? k;
  if (base(x.key) !== base(y.key)) return false;
  const plain = x.key === base(x.key) ? a : b;
  return physicalCode(parseShortcut(plain)) !== undefined;
}
