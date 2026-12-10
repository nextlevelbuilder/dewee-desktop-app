import { create } from "zustand";
import { type Density, type Locale, PREFERENCES_KEY, readSavedPreferences, type ThemePref } from "./early-preferences";

export {
  applyDocumentPreferences,
  type Density,
  type DocumentPreferences,
  detectLocale,
  documentPreferences,
  type Locale,
  resolveTheme,
  type ThemePref,
} from "./early-preferences";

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

export function createPreferences(storage: PreferenceStorage, defaultLocale: Locale) {
  let raw: string | null = null;
  try {
    raw = storage.get(PREFERENCES_KEY);
  } catch {
    raw = null;
  }
  const saved = readSavedPreferences(raw, defaultLocale);
  const persist = (s: Saved) => {
    try {
      storage.set(
        PREFERENCES_KEY,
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
      ...saved,
      setLocale: (locale) => update({ locale }),
      setTheme: (theme) => update({ theme }),
      setDensity: (density) => update({ density }),
      setOrnaments: (ornaments) => update({ ornaments }),
      setReduceMotion: (reduceMotion) => update({ reduceMotion }),
    };
  });
}
