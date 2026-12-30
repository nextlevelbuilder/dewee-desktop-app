import {
  type Availability,
  applyDocumentPreferences,
  type Capabilities,
  type Catalog,
  documentPreferences,
  type FeatureId,
  type GateReason,
  type Locale,
  type PreferencesState,
  type Transport,
  translate,
  type Vars,
} from "@dewee/core";
import { UiLocaleContext } from "@dewee/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { StoreApi, UseBoundStore } from "zustand";
import type { AppViewWindowHost } from "./features/apps/panel/view-window";
import type { ComputerUseHost } from "./features/computer-use/host";
import type { DraftStore } from "./features/conversation/draft-persistence";
import type { DeepLinkHost } from "./features/deeplinks/follow";
import type { ManagedServer } from "./features/start/managed-server";
import type { ServerTrustHost } from "./features/start/server-trust";
import type { UpdaterHost } from "./features/updates/host";
import type { PwaHost } from "./shell/pwa";

export type Platform = "web" | "desktop";

/** A tab opened ahead of the link it will show (`Runtime.reserveExternal`). */
export interface ExternalTab {
  /** Sends the tab to `url`; a tab the person already closed opens a new one. */
  go(url: string): void;
  /** Closes the tab, when the step that would have filled it failed. */
  close(): void;
}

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
   * Web only: opens an empty tab now, inside the click that asked for it, so a link that
   * only arrives after a server answer can still open there (Safari and iOS block a
   * window opened later). The tab must be sent to a URL or closed. Desktop leaves it
   * unset: the system browser opens whenever asked.
   */
  reserveExternal?(): ExternalTab | null;
  /**
   * Desktop only: the host calls `confirm` when the user asks to close the window, and
   * closes it only if that resolves true, so the app can warn before in-memory work is
   * lost. Returns an unsubscribe function. Web leaves it unset; `beforeunload` covers it.
   */
  onCloseRequested?(confirm: () => Promise<boolean>): () => void;
  /**
   * Desktop only: told whenever unsent work appears, changes or is gone, so the host can
   * ask before the OS ends the app (logging out, shutting down, the macOS Dock's Quit),
   * where it must answer at once and cannot wait for `onCloseRequested`. `reason` is a
   * short sentence in the app's language the OS may show; null means nothing unsent.
   */
  reportUnsent?(reason: string | null): void;
  /**
   * Desktop only: conversations that `dewee://` links name, validated by the host. Following one
   * only shows that conversation.
   */
  deepLinks?: DeepLinkHost;
  /**
   * Where verified composer drafts are kept, encrypted, so they survive a restart. Unset (demo
   * and signed-out builds): drafts stay in memory only.
   */
  drafts?: DraftStore;
  /** Install and update adapter; the web/PWA host provides one, desktop has none. */
  pwa?: PwaHost;
  /**
   * The separate origin that serves the mini-app view proxy (`contracts/app-view/`), as an
   * exact origin string. Unset keeps mini-app views off: the host sets it only where the
   * proxy is served and its isolation has passed review for that platform.
   */
  appViewOrigin?: string;
  /**
   * Desktop only: the separate mini-app view window. When set, panels open views there
   * and never in this page, because only a separate browser environment can close the
   * network channels a view's content policy cannot govern (#158). The desktop host sets
   * it together with `appViewOrigin`, and only where it can open that window.
   */
  appViewWindow?: AppViewWindowHost;
  /**
   * Desktop only: the server policy the organization set for this device, as the native
   * host read it at start. The host enforces it; screens only show it. Unset: no policy.
   */
  managedServer?: ManagedServer;
  /**
   * Desktop only: server certificate review and pins, which the native host runs and
   * confirms in its own windows. Unset: the browser decides which certificates it trusts.
   */
  serverTrust?: ServerTrustHost;
  /**
   * Desktop only: Computer Use as the native host runs it (the device opt-in, its state, stop
   * and resume). The host keeps the consent prompt itself. Unset: no Computer Use.
   */
  computerUse?: ComputerUseHost;
  /**
   * Desktop only: in-app updates as the native host runs them (check, background download,
   * Restart to update). Unset: updates are not offered here (web/PWA, demo builds).
   */
  updater?: UpdaterHost;
  /**
   * Opens a file an agent linked in this person's own conversation (`chat.file.open`). Called
   * straight from the click, before anything is awaited, so the web host may open its tab.
   * The web host shows a passive file in a new tab and downloads anything else; the desktop
   * host saves it to its cache, opens a passive file with the system viewer and shows anything
   * else in its folder, never running it. Rejects with the transport's error. Unset: agent file
   * links stay plain text, as in a demo or a signed-out build.
   */
  openAgentFile?(request: AgentFileRequest): Promise<AgentFileOutcome>;
}

/** What `openAgentFile` opens: the file's path as the agent wrote it, in this workspace and conversation. */
export interface AgentFileRequest {
  workspaceId: string;
  sessionKey: string;
  path: string;
  /** The link's text, or the file's base name: never shown as a path. */
  label: string;
}

/** How a host gave the person the file. */
export interface AgentFileOutcome {
  outcome: "opened" | "downloaded" | "revealed";
  /** The name it was saved under, when the host saved it (desktop). */
  filename?: string;
  /**
   * A file shown in its folder that the host could not mark as downloaded from the internet
   * (desktop), so the system may not check it before it opens: the person is told.
   */
  unmarked?: boolean;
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

const noSubscription = () => () => {};

/** Follows the capability map, so a screen renders again when the server's read changes it. */
function useCapabilitySubscription(capabilities: Capabilities): (listener: () => void) => () => void {
  return useCallback((listener: () => void) => capabilities.subscribe?.(listener) ?? noSubscription(), [capabilities]);
}

export function useAvailability(feature: FeatureId): Availability {
  const { capabilities } = useRuntime();
  return useSyncExternalStore(useCapabilitySubscription(capabilities), () => capabilities.get(feature));
}

/** Why `feature` is not live, when the map says (server-read maps do; fixed maps do not). */
export function useGateReason(feature: FeatureId): GateReason | undefined {
  const { capabilities } = useRuntime();
  return useSyncExternalStore(useCapabilitySubscription(capabilities), () => capabilities.reason?.(feature));
}

/** A number that changes whenever the capability map may have; for readers of several ids at once. */
export function useCapabilityRevision(): number {
  const { capabilities } = useRuntime();
  return useSyncExternalStore(useCapabilitySubscription(capabilities), () => capabilities.revision?.() ?? 0);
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
  const density = runtime.preferences((s) => s.density);
  const ornaments = runtime.preferences((s) => s.ornaments);
  const reduceMotion = runtime.preferences((s) => s.reduceMotion);
  const prefersDark = usePrefersDark();
  // The start-up script (`earlyPreferencesScript`) already put the stored values there before
  // the first paint; this keeps the root current as they change.
  useEffect(() => {
    applyDocumentPreferences(
      document.documentElement,
      documentPreferences({ theme, locale, density, ornaments, reduceMotion }, prefersDark),
    );
  }, [theme, locale, prefersDark, density, ornaments, reduceMotion]);
  return null;
}

/** Shares the current language with @dewee/ui primitives that carry default labels. */
function UiLocaleSync({ runtime, children }: { runtime: Runtime; children: ReactNode }) {
  const locale = runtime.preferences((s) => s.locale);
  return <UiLocaleContext.Provider value={locale}>{children}</UiLocaleContext.Provider>;
}

export function RuntimeProvider({ runtime, children }: { runtime: Runtime; children: ReactNode }) {
  const queryClient = useMemo(() => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } }), []);
  return (
    <RuntimeContext.Provider value={runtime}>
      <QueryClientProvider client={queryClient}>
        <DocumentSync runtime={runtime} />
        <UiLocaleSync runtime={runtime}>{children}</UiLocaleSync>
      </QueryClientProvider>
    </RuntimeContext.Provider>
  );
}
