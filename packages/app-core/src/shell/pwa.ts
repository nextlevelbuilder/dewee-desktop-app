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
  /**
   * Another tab activated a new version, which now controls this tab too while it still
   * runs the old code. This tab reloads only when the user chooses to or on the next
   * page change without unsent text; it is never reloaded from elsewhere.
   */
  reloadRequired: boolean;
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
  /**
   * Activate the waiting version and reload this tab into it; falls back to
   * `reloadFromNetwork` if activation fails. With `reloadRequired` it only reloads.
   */
  applyUpdate(): Promise<void>;
  /** Plain reload (Retry, a failed page). Keeps the installed app shell, so it works offline. */
  reload(): void;
  /**
   * Full reload of the current network version, bypassing any cached app shell. Only for
   * a failed update activation or a server that needs a different client version.
   */
  reloadFromNetwork(): Promise<void>;
}

const INERT_SNAPSHOT: PwaSnapshot = { install: "unsupported", installHintDismissed: true, updateReady: false, reloadRequired: false };

export const NO_PWA: PwaHost = {
  getSnapshot: () => INERT_SNAPSHOT,
  subscribe: () => () => {},
  promptInstall: async () => {},
  dismissInstallHint: () => {},
  applyUpdate: async () => {},
  reload: () => window.location.reload(),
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
 * Single-line fields that may hold typing worth keeping. Search fields, pickers,
 * passwords and fields the user cannot edit are left out: losing them loses nothing.
 */
const TEXT_INPUTS =
  'input:is(:not([type]),[type="text"],[type="email"],[type="url"],[type="tel"]):not([readonly],:disabled,[role="combobox"],[role="searchbox"])';

/**
 * True when reloading now could lose typing. Besides drafts registered through
 * `useUnsentDraft`, any non-empty text field (multi-line or single-line) or rich-text
 * editor on the page counts, so composers that have not registered yet are still protected.
 */
export function hasUnsentDraft(doc: Document = document): boolean {
  if (useDraftCount.getState().count > 0) return true;
  for (const el of doc.querySelectorAll<HTMLTextAreaElement>("textarea")) if (el.value.trim()) return true;
  for (const el of doc.querySelectorAll<HTMLInputElement>(TEXT_INPUTS)) if (el.value.trim()) return true;
  for (const el of doc.querySelectorAll<HTMLElement>('[contenteditable="true"],[contenteditable=""]'))
    if (el.textContent?.trim()) return true;
  return false;
}

/** Session-scoped: a postponed update applies on the next navigation. */
export const useUpdatePostponed = create<{ postponed: boolean }>(() => ({ postponed: false }));
