import { useSyncExternalStore } from "react";

/**
 * In-app updates as the desktop host runs them (`apps/desktop/src-tauri/src/updater.rs`).
 * Display state only: the host checks the channel's manifest, downloads and verifies the
 * signature, and installs only when the person asks.
 */
export type UpdateFailure = "check" | "download" | "install";

/** `not-configured`: a build without an update channel; `manual-install`: a Linux package. */
export type UpdateUnavailable = "not-configured" | "manual-install";

export type UpdateView =
  | { currentVersion: string; phase: "idle" | "checking" | "up-to-date" }
  | { currentVersion: string; phase: "downloading" | "ready"; version: string }
  | { currentVersion: string; phase: "failed"; reason: UpdateFailure }
  | { currentVersion: string; phase: "unavailable"; reason: UpdateUnavailable };

export interface UpdaterHost {
  view(): UpdateView;
  subscribe(listener: () => void): () => void;
  /** Checks now; the result arrives through `subscribe`. */
  check(): void;
  /**
   * Installs the downloaded version and reopens Dewee. Resolves `unsent-work` when the host
   * refused because unsent work would be lost (the update stays ready); rejects on failure.
   */
  install(): Promise<"restarting" | "unsent-work">;
}

const FAILURES: ReadonlySet<string> = new Set<UpdateFailure>(["check", "download", "install"]);
const UNAVAILABLE: ReadonlySet<string> = new Set<UpdateUnavailable>(["not-configured", "manual-install"]);
/** A version as the host reports it: semver with an optional prerelease, nothing else. */
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The host's update view, checked: anything it does not know is refused. */
export function parseUpdateView(raw: unknown): UpdateView | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { currentVersion, phase, version, reason } = raw as Record<string, unknown>;
  if (typeof currentVersion !== "string" || !VERSION.test(currentVersion)) return null;
  switch (phase) {
    case "idle":
    case "checking":
    case "up-to-date":
      return { currentVersion, phase };
    case "downloading":
    case "ready":
      return typeof version === "string" && VERSION.test(version) ? { currentVersion, phase, version } : null;
    case "failed":
      return typeof reason === "string" && FAILURES.has(reason) ? { currentVersion, phase, reason: reason as UpdateFailure } : null;
    case "unavailable":
      return typeof reason === "string" && UNAVAILABLE.has(reason) ? { currentVersion, phase, reason: reason as UpdateUnavailable } : null;
    default:
      return null;
  }
}

/** Follows the host's update view. */
export function useUpdateView(host: UpdaterHost): UpdateView {
  return useSyncExternalStore(
    (cb) => host.subscribe(cb),
    () => host.view(),
  );
}
