import { create } from "zustand";

export type Locale = "en" | "vi";
export type ThemePref = "light" | "dark" | "system";
export type Density = "comfortable" | "compact";

export interface PreferencesState {
  locale: Locale;
  theme: ThemePref;
  density: Density;
  /** Decorative drum ornament in empty states. */
  ornaments: boolean;
  /** Turn off animation even when the system does not ask for reduced motion. */
  reduceMotion: boolean;
  setLocale(locale: Locale): void;
  setTheme(theme: ThemePref): void;
  setDensity(density: Density): void;
  setOrnaments(on: boolean): void;
  setReduceMotion(on: boolean): void;
}

type Saved = Pick<PreferencesState, "locale" | "theme" | "density" | "ornaments" | "reduceMotion">;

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
  let saved: Partial<Record<keyof Saved, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(storage.get(KEY) ?? "{}");
    if (parsed && typeof parsed === "object") saved = parsed as typeof saved;
  } catch {
    saved = {};
  }
  const persist = (s: Saved) => {
    try {
      storage.set(
        KEY,
        JSON.stringify({ locale: s.locale, theme: s.theme, density: s.density, ornaments: s.ornaments, reduceMotion: s.reduceMotion }),
      );
    } catch {
      /* storage unavailable: preferences stay in memory */
    }
  };
  return create<PreferencesState>((set, get) => {
    const update = (patch: Partial<Saved>) => {
      set(patch);
      persist(get());
    };
    return {
      locale: saved.locale === "vi" || saved.locale === "en" ? saved.locale : defaultLocale,
      theme: saved.theme === "light" || saved.theme === "dark" || saved.theme === "system" ? saved.theme : "system",
      density: saved.density === "compact" ? "compact" : "comfortable",
      ornaments: typeof saved.ornaments === "boolean" ? saved.ornaments : true,
      reduceMotion: typeof saved.reduceMotion === "boolean" ? saved.reduceMotion : false,
      setLocale: (locale) => update({ locale }),
      setTheme: (theme) => update({ theme }),
      setDensity: (density) => update({ density }),
      setOrnaments: (ornaments) => update({ ornaments }),
      setReduceMotion: (reduceMotion) => update({ reduceMotion }),
    };
  });
}

export function resolveTheme(pref: ThemePref, prefersDark: boolean): "light" | "dark" {
  return pref === "system" ? (prefersDark ? "dark" : "light") : pref;
}
