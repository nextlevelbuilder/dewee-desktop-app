import type { QueryClient } from "@tanstack/react-query";

/** Who and where an attempt belongs to: the server, the signed-in principal and the workspace. */
export interface AttemptScope {
  server: string;
  principal: string;
  ws: string;
}

export type ReconnectResult =
  | { kind: "done"; link: string; expiresAt: number }
  | { kind: "unknown" }
  | { kind: "signed-out" }
  | { kind: "owner-only" }
  | { kind: "denied" }
  | { kind: "gone" }
  | { kind: "off" }
  | { kind: "busy" }
  | { kind: "final" }
  | { kind: "link-refused" };

/**
 * One person's reconnect action on one connector: its key, whether it is in flight, and its
 * outcome. It lives above the dialog (one store per query client, so per app root), so closing
 * the dialog while it is in flight, or after an unknown outcome, never drops the key: opening the
 * dialog again resumes the same action, and its Try again sends the same key. It is keyed by the
 * server, principal and workspace it was confirmed under, and every attempt is dropped when the
 * signed-in account changes, so no one else's key is ever sent.
 */
export interface ReconnectAttempt {
  key: string;
  pending: boolean;
  result: ReconnectResult | null;
  /** When the answer arrived; a list read answered before it says nothing about this write. */
  settledAt: number;
  /** When the list had last been answered at that moment. */
  listAnsweredAt: number;
  /** When Try again may be pressed: the server's requested wait after the answer. */
  readyAt: number;
}

/** Outcomes that need the same key again: the write may have happened, or was not taken yet. */
export const SAME_KEY: ReadonlySet<ReconnectResult["kind"]> = new Set(["unknown", "busy"]);

/** Whether a done attempt's console link has expired (or never said when it would). */
export const expired = (result: ReconnectResult | null, now = Date.now()): boolean => result?.kind === "done" && !(now < result.expiresAt);

export class ReconnectAttempts {
  private readonly attempts = new Map<string, ReconnectAttempt>();
  private readonly listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  get(scope: AttemptScope, connectorId: string): ReconnectAttempt | undefined {
    return this.attempts.get(slot(scope, connectorId));
  }
  set(scope: AttemptScope, connectorId: string, attempt: ReconnectAttempt | undefined) {
    if (attempt) this.attempts.set(slot(scope, connectorId), attempt);
    else this.attempts.delete(slot(scope, connectorId));
    this.emit();
  }
  /** The person closed the dialog: forget an action that is over, keep one in flight or not confirmed. */
  closed(scope: AttemptScope, connectorId: string) {
    const attempt = this.get(scope, connectorId);
    if (attempt && !attempt.pending && !(attempt.result && SAME_KEY.has(attempt.result.kind))) this.set(scope, connectorId, undefined);
  }
  /**
   * The dialog mounted or unmounted without being closed (a remount, a link followed): forget a
   * final outcome and an expired link, keep one in flight, not confirmed, or a link still valid
   * whose answer came while the dialog was closed.
   */
  tidy(scope: AttemptScope, connectorId: string) {
    const attempt = this.get(scope, connectorId);
    if (!attempt || attempt.pending || !attempt.result) return;
    if (SAME_KEY.has(attempt.result.kind)) return;
    if (attempt.result.kind === "done" && !expired(attempt.result)) return;
    this.set(scope, connectorId, undefined);
  }
  /** The signed-in account changed: nothing of the previous one is kept. */
  clear() {
    if (this.attempts.size === 0) return;
    this.attempts.clear();
    this.emit();
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }
}

const slot = ({ server, principal, ws }: AttemptScope, connectorId: string) => [server, principal, ws, connectorId].join("\u0000");
const stores = new WeakMap<QueryClient, ReconnectAttempts>();

/** The reconnect actions of this app root's query client. */
export function reconnectAttempts(qc: QueryClient): ReconnectAttempts {
  let store = stores.get(qc);
  if (!store) {
    store = new ReconnectAttempts();
    stores.set(qc, store);
  }
  return store;
}
