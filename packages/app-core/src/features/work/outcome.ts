import { WORKSPACE_UNCONFIRMED } from "../../shell/app-status";

/**
 * Outcome of a security-sensitive side effect (approve, deny, stop). Decisions are
 * never optimistic: the UI shows "pending" until the server answers, and anything
 * other than an explicit confirmation is reconciled by refetching, never retried.
 */
export type SideEffectOutcome =
  /** The server confirmed the change. */
  | { kind: "confirmed" }
  /** The item no longer exists or is no longer pending (already decided, expired, finished). */
  | { kind: "stale" }
  /**
   * The server refused: no authority, or the request cannot be taken as asked.
   * `code` is the server's error code, used to explain why.
   */
  | { kind: "refused"; code: string }
  /** An earlier run of the same command started but never reported a result. */
  | { kind: "prior-unknown" }
  /**
   * Never sent: the app holds changes while Dewee confirms which workspace is active.
   * Nothing happened on the server, so the person can decide again once it is confirmed.
   */
  | { kind: "paused" }
  /**
   * No reliable answer (network, timeout, server failure): state must be re-checked.
   * `notApplied` marks a retryable "unavailable" reply, which says the change was not
   * made; the UI still re-checks before offering to decide again.
   */
  | { kind: "unknown"; notApplied?: boolean };

const REFUSED = new Set(["UNAUTHORIZED", "PERMISSION_DENIED", "POLICY_DENIED", "INVALID_REQUEST", "TENANT_ACCESS_REVOKED"]);

function errorCode(err: unknown): string {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

function isRetryable(err: unknown): boolean {
  return err !== null && typeof err === "object" && "retryable" in err && (err as { retryable: unknown }).retryable === true;
}

/** Classify a thrown error. Unrecognised failures are "unknown", never "confirmed". */
export function classifyError(err: unknown): SideEffectOutcome {
  const code = errorCode(err);
  if (code === WORKSPACE_UNCONFIRMED) return { kind: "paused" };
  if (code === "NOT_FOUND") return { kind: "stale" };
  // Proposed mapping: the published contract for these methods does not list this
  // code, so the copy for it stays hedged ("may not have finished").
  if (code === "FAILED_PRECONDITION") return { kind: "prior-unknown" };
  if (REFUSED.has(code)) return { kind: "refused", code };
  if (code === "UNAVAILABLE" && isRetryable(err)) return { kind: "unknown", notApplied: true };
  return { kind: "unknown" };
}
