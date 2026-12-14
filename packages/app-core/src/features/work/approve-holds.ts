import { useCallback, useSyncExternalStore } from "react";
import { type SessionState, useSession } from "../../shell/session";

/**
 * Approvals this person may no longer approve from this app, kept on the device.
 *
 * Dewee refuses an approve with `approval_prior_outcome_unknown` when an earlier approval of the
 * same command started and never reported a result. It approves such a request again only with an
 * explicit `confirm_unknown_outcome`, which this app never sends. Nothing Dewee lists says so
 * ahead of time: the check runs when a decision is sent, and the listed `approve_allowed` does not
 * carry it. So the refusal is remembered here, per principal and workspace (and server once the session layer reports one), and the
 * approval detail offers only Deny for it after a reload, a workspace or account switch and back,
 * or another window of the app.
 *
 * Only approval ids and the time each was held are stored, never a command or a reason. A hold
 * never offers anything: the worst a lost hold costs is one more refused approve. Holds are kept
 * for `HOLD_TTL_MS`, far longer than a request waits, and at most `MAX_HELD` per scope.
 */

/** Minimal storage surface; the browser's localStorage in both hosts. */
export interface HoldStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const PREFIX = "dewee.work.approve-held.v1";
const MAX_HELD = 200;
/** An approval id, as Dewee takes it, is at most 100 characters. */
const MAX_ID = 100;
export const HOLD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Storage key for one server, principal and workspace, or null while the principal or workspace
 * is unknown. The server is `-` until the session layer reports one.
 */
export function approveHoldKey(s: Pick<SessionState, "server" | "user" | "workspace">): string | null {
  if (!s.user || !s.workspace) return null;
  return [PREFIX, s.server ?? "-", s.user.id, s.workspace.id].map(encodeURIComponent).join("|");
}

function defaultStorage(): HoldStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The holds saved under `key` that have not run out, as approval id to the time it was held. */
function load(key: string, storage: HoldStorage | null, now: number): Record<string, number> {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const kept: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (id.length === 0 || id.length > MAX_ID) continue;
      if (typeof at !== "number" || !Number.isFinite(at) || at > now || now - at > HOLD_TTL_MS) continue;
      kept[id] = at;
    }
    return kept;
  } catch {
    return {};
  }
}

const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another window of the app holding a request is seen here too.
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith(PREFIX)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Whether approving `id` is held under `key`. */
export function isApproveHeld(key: string | null, id: string, storage: HoldStorage | null = defaultStorage(), now = Date.now()): boolean {
  return key !== null && id in load(key, storage, now);
}

/** Holds approving `id` under `key`, keeping the newest `MAX_HELD` holds. */
export function holdApprove(key: string | null, id: string, storage: HoldStorage | null = defaultStorage(), now = Date.now()): void {
  if (key === null || id.length === 0 || id.length > MAX_ID) return;
  const held = { ...load(key, storage, now), [id]: now };
  const newest = Object.entries(held)
    .sort(([, a], [, b]) => b - a)
    .slice(0, MAX_HELD);
  try {
    storage?.setItem(key, JSON.stringify(Object.fromEntries(newest)));
  } catch {
    /* storage full or unavailable: the open detail still holds it for this session */
  }
  notify();
}

/** The storage key of the signed-in scope, for recording a hold when a decision is answered. */
export const useApproveHoldKey = () => useSession(approveHoldKey);

/** Whether approving `id` is held for the signed-in scope; follows new holds and other windows. */
export function useApproveHeld(id: string): boolean {
  const key = useApproveHoldKey();
  const snapshot = useCallback(() => isApproveHeld(key, id), [key, id]);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
