import { create } from "zustand";

export type Locale = "en" | "vi";
export type ThemePref = "light" | "dark" | "system";

export interface PreferencesState {
  locale: Locale;
  theme: ThemePref;
  setLocale(locale: Locale): void;
  setTheme(theme: ThemePref): void;
}

/** Key-value store for local-only, non-secret UI preferences. */
export interface PreferenceStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export const memoryStorage = (): PreferenceStorage => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

const KEY = "dewee.prefs.v1";

export function detectLocale(languages: readonly string[] | undefined): Locale {
  return languages?.some((l) => l.toLowerCase().startsWith("vi")) ? "vi" : "en";
}

export function createPreferences(storage: PreferenceStorage, defaultLocale: Locale) {
  let saved: Partial<Pick<PreferencesState, "locale" | "theme">> = {};
  try {
    saved = JSON.parse(storage.get(KEY) ?? "{}");
  } catch {
    saved = {};
  }
  const persist = (s: Pick<PreferencesState, "locale" | "theme">) => {
    try {
      storage.set(KEY, JSON.stringify({ locale: s.locale, theme: s.theme }));
    } catch {
      /* storage unavailable: preferences stay in memory */
    }
  };
  return create<PreferencesState>((set, get) => ({
    locale: saved.locale === "vi" || saved.locale === "en" ? saved.locale : defaultLocale,
    theme: saved.theme === "light" || saved.theme === "dark" || saved.theme === "system" ? saved.theme : "system",
    setLocale(locale) {
      set({ locale });
      persist(get());
    },
    setTheme(theme) {
      set({ theme });
      persist(get());
    },
  }));
}

export function resolveTheme(pref: ThemePref, prefersDark: boolean): "light" | "dark" {
  return pref === "system" ? (prefersDark ? "dark" : "light") : pref;
}
