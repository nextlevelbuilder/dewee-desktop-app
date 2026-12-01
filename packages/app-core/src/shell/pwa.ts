import { useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { useRuntime } from "../runtime";

/**
 * - unsupported: the host cannot install this app (desktop, most desktop browsers before they offer it).
 * - available:   the browser offered installation; `promptInstall` shows its dialog.
 * - ios-manual:  iOS/iPadOS, where the user adds the app from the Share sheet.
 * - installed:   already running as an installed app.
 */
export type InstallState = "unsupported" | "available" | "ios-manual" | "installed";

export interface PwaSnapshot {
  install: InstallState;
  /** The one-time install hint was dismissed on this device. */
  installHintDismissed: boolean;
  /** A new app version is downloaded and waiting to activate. */
  updateReady: boolean;
}

/**
 * Host adapter for installation and app updates. The web entry implements it with the
 * service worker; the desktop app has no PWA and uses the inert default. Shared code
 * never imports the service-worker registration module directly.
 */
export interface PwaHost {
  getSnapshot(): PwaSnapshot;
  subscribe(listener: () => void): () => void;
  promptInstall(): Promise<void>;
  dismissInstallHint(): void;
  /** Activate the waiting version and reload into it; falls back to `reloadFromNetwork` if activation fails. */
  applyUpdate(): Promise<void>;
  /** Full reload of the current network version, bypassing any cached app shell. */
  reloadFromNetwork(): Promise<void>;
}

const INERT_SNAPSHOT: PwaSnapshot = { install: "unsupported", installHintDismissed: true, updateReady: false };

export const NO_PWA: PwaHost = {
  getSnapshot: () => INERT_SNAPSHOT,
  subscribe: () => () => {},
  promptInstall: async () => {},
  dismissInstallHint: () => {},
  applyUpdate: async () => {},
  reloadFromNetwork: async () => window.location.reload(),
};

export function usePwaHost(): PwaHost {
  return useRuntime().pwa ?? NO_PWA;
}

export function usePwa(): { host: PwaHost; snapshot: PwaSnapshot } {
  const host = usePwaHost();
  const snapshot = useSyncExternalStore(
    (cb) => host.subscribe(cb),
    () => host.getSnapshot(),
  );
  return { host, snapshot };
}

const useDraftCount = create<{ count: number }>(() => ({ count: 0 }));

/**
 * Screens with a composer call this while the user has text they have not sent, so an
 * app update never reloads over it.
 */
export function useUnsentDraft(hasDraft: boolean): void {
  useEffect(() => {
    if (!hasDraft) return;
    useDraftCount.setState((s) => ({ count: s.count + 1 }));
    return () => useDraftCount.setState((s) => ({ count: s.count - 1 }));
  }, [hasDraft]);
}

/**
 * True when reloading now could lose typing. Besides drafts registered through
 * `useUnsentDraft`, any non-empty multi-line text field or rich-text editor on the page
 * counts, so composers that have not registered yet are still protected.
 */
export function hasUnsentDraft(doc: Document = document): boolean {
  if (useDraftCount.getState().count > 0) return true;
  for (const el of doc.querySelectorAll<HTMLTextAreaElement>("textarea")) if (el.value.trim()) return true;
  for (const el of doc.querySelectorAll<HTMLElement>('[contenteditable="true"],[contenteditable=""]'))
    if (el.textContent?.trim()) return true;
  return false;
}

/** Session-scoped: a postponed update applies on the next navigation. */
export const useUpdatePostponed = create<{ postponed: boolean }>(() => ({ postponed: false }));
