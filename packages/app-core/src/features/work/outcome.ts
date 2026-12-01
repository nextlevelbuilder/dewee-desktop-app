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
  /** The server refused: no authority, or the request cannot be taken as asked. */
  | { kind: "refused" }
  /** An earlier run of the same command started but never reported a result. */
  | { kind: "prior-unknown" }
  /** No reliable answer (network, timeout, server failure): state must be re-checked. */
  | { kind: "unknown" };

const REFUSED = new Set(["UNAUTHORIZED", "PERMISSION_DENIED", "POLICY_DENIED", "INVALID_REQUEST", "TENANT_ACCESS_REVOKED"]);

function errorCode(err: unknown): string {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

/** Classify a thrown error. Unrecognised failures are "unknown", never "confirmed". */
export function classifyError(err: unknown): SideEffectOutcome {
  const code = errorCode(err);
  if (code === "NOT_FOUND") return { kind: "stale" };
  if (code === "FAILED_PRECONDITION") return { kind: "prior-unknown" };
  if (REFUSED.has(code)) return { kind: "refused" };
  return { kind: "unknown" };
}
