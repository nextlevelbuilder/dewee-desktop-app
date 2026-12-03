/**
 * Local-only, non-secret UI preferences as stored, read and put on the document root.
 *
 * The preference store (`createPreferences`) and the start-up script (`earlyPreferencesScript`)
 * both read them through these functions, so the first painted frame and the running app agree.
 * The start-up script is built from the source of the functions below, so each one may refer
 * only to its arguments, to the others listed in `earlyPreferencesScript` and to globals.
 */

export type Locale = "en" | "vi";
export type ThemePref = "light" | "dark" | "system";
export type Density = "comfortable" | "compact";

export interface SavedPreferences {
  locale: Locale;
  theme: ThemePref;
  density: Density;
  /** Decorative drum ornament in empty states. */
  ornaments: boolean;
  /** Turn off animation even when the system does not ask for reduced motion. */
  reduceMotion: boolean;
}

/** What the document root carries for the preferences: `data-theme`, `lang`, `data-density`, … */
export interface DocumentPreferences {
  theme: "light" | "dark";
  lang: Locale;
  density: Density;
  ornaments: "on" | "off";
  motion: "reduce" | "system";
}

export const PREFERENCES_KEY = "dewee.prefs.v1";

export function detectLocale(languages: readonly string[] | undefined): Locale {
  return languages?.some((l) => l.toLowerCase().startsWith("vi")) ? "vi" : "en";
}

/**
 * The stored preferences, validated: anything missing, unknown or unreadable falls back to
 * `defaultLocale`, System theme, Comfortable density, ornaments on and system motion.
 */
export function readSavedPreferences(raw: string | null, defaultLocale: Locale): SavedPreferences {
  let saved: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (parsed && typeof parsed === "object") saved = parsed as Record<string, unknown>;
  } catch {
    saved = {};
  }
  return {
    locale: saved.locale === "vi" || saved.locale === "en" ? saved.locale : defaultLocale,
    theme: saved.theme === "light" || saved.theme === "dark" || saved.theme === "system" ? saved.theme : "system",
    density: saved.density === "compact" ? "compact" : "comfortable",
    ornaments: typeof saved.ornaments === "boolean" ? saved.ornaments : true,
    reduceMotion: typeof saved.reduceMotion === "boolean" ? saved.reduceMotion : false,
  };
}

export function resolveTheme(pref: ThemePref, prefersDark: boolean): "light" | "dark" {
  return pref === "system" ? (prefersDark ? "dark" : "light") : pref;
}

export function documentPreferences(p: SavedPreferences, prefersDark: boolean): DocumentPreferences {
  return {
    theme: resolveTheme(p.theme, prefersDark),
    lang: p.locale,
    density: p.density,
    ornaments: p.ornaments ? "on" : "off",
    motion: p.reduceMotion ? "reduce" : "system",
  };
}

export function applyDocumentPreferences(root: Pick<HTMLElement, "dataset" | "lang">, d: DocumentPreferences): void {
  root.dataset.theme = d.theme;
  root.lang = d.lang;
  root.dataset.density = d.density;
  root.dataset.ornaments = d.ornaments;
  root.dataset.motion = d.motion;
}

/** The parts of a browser window the start-up script reads. */
export interface EarlyWindow {
  localStorage?: Pick<Storage, "getItem">;
  navigator?: { languages?: readonly string[] };
  matchMedia?: (query: string) => { matches: boolean };
  document: { documentElement: Pick<HTMLElement, "dataset" | "lang"> };
}

/**
 * Puts the stored preferences on the document root, as the app will once it starts. Never
 * throws: storage that cannot be read gives the defaults, and any other failure leaves the
 * root to the app.
 */
export function applyStoredPreferences(win: EarlyWindow, key: string): void {
  try {
    let raw: string | null = null;
    try {
      raw = win.localStorage?.getItem(key) ?? null;
    } catch {
      raw = null;
    }
    let dark = false;
    try {
      dark = win.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
    } catch {
      dark = false;
    }
    const saved = readSavedPreferences(raw, detectLocale(win.navigator?.languages));
    applyDocumentPreferences(win.document.documentElement, documentPreferences(saved, dark));
    // mutant: the start-up script leaves the density to the app
    delete win.document.documentElement.dataset.density;
  } catch {
    // The app applies the preferences when it starts.
  }
}

/**
 * A classic script, run in `<head>` before the first paint, that applies the stored
 * preferences to `window`. Built from the functions above, so it reads storage with the
 * same validation and fallbacks as the preference store.
 */
export function earlyPreferencesScript(): string {
  const parts = [detectLocale, readSavedPreferences, resolveTheme, documentPreferences, applyDocumentPreferences, applyStoredPreferences];
  return `(function () {\n${parts.map(String).join("\n")}\n${applyStoredPreferences.name}(window, ${JSON.stringify(PREFERENCES_KEY)});\n})();\n`;
}
