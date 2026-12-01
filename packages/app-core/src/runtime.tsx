import {
  type Availability,
  type Capabilities,
  type Catalog,
  type FeatureId,
  type Locale,
  type PreferencesState,
  resolveTheme,
  type Transport,
  translate,
  type Vars,
} from "@dewee/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { StoreApi, UseBoundStore } from "zustand";

export type Platform = "web" | "desktop";

export interface Runtime {
  platform: Platform;
  /** Demo builds render labelled fixtures; production builds never set this. */
  demo: boolean;
  transport: Transport;
  capabilities: Capabilities;
  preferences: UseBoundStore<StoreApi<PreferencesState>>;
  /** Opens a URL in the system browser (desktop) or a new tab (web). */
  openExternal(url: string): void;
  /**
   * Desktop only: the host calls `confirm` when the user asks to close the window, and
   * closes it only if that resolves true, so the app can warn before in-memory work is
   * lost. Returns an unsubscribe function. Web leaves it unset; `beforeunload` covers it.
   */
  onCloseRequested?(confirm: () => Promise<boolean>): () => void;
}

const RuntimeContext = createContext<Runtime | null>(null);

export function useRuntime(): Runtime {
  const r = useContext(RuntimeContext);
  if (!r) throw new Error("RuntimeProvider missing");
  return r;
}

export function useLocale(): Locale {
  return useRuntime().preferences((s) => s.locale);
}

/** Bind a colocated message catalog to the current locale. */
export function useT<K extends string>(catalog: Catalog<K>) {
  const locale = useLocale();
  return useMemo(() => (key: K, vars?: Vars) => translate(catalog, locale, key, vars), [catalog, locale]);
}

export function useAvailability(feature: FeatureId): Availability {
  return useRuntime().capabilities.get(feature);
}

export function useConnectionState() {
  const { transport } = useRuntime();
  return useSyncExternalStore(
    (cb) => transport.onState(cb),
    () => transport.state(),
  );
}

function usePrefersDark(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
      mq?.addEventListener("change", cb);
      return () => mq?.removeEventListener("change", cb);
    },
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
  );
}

function DocumentSync({ runtime }: { runtime: Runtime }) {
  const theme = runtime.preferences((s) => s.theme);
  const locale = runtime.preferences((s) => s.locale);
  const prefersDark = usePrefersDark();
  useEffect(() => {
    document.documentElement.dataset.theme = resolveTheme(theme, prefersDark);
    document.documentElement.lang = locale;
  }, [theme, locale, prefersDark]);
  return null;
}

export function RuntimeProvider({ runtime, children }: { runtime: Runtime; children: ReactNode }) {
  const queryClient = useMemo(() => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } }), []);
  return (
    <RuntimeContext.Provider value={runtime}>
      <QueryClientProvider client={queryClient}>
        <DocumentSync runtime={runtime} />
        {children}
      </QueryClientProvider>
    </RuntimeContext.Provider>
  );
}
