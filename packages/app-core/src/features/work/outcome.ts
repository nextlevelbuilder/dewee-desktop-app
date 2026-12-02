import { type ConnectionState, classifyError, type ErrorKind } from "@dewee/core";
import { WORKSPACE_UNCONFIRMED } from "../../shell/app-status";

/** Why the server refused a side effect, as the shared classifier explains it. */
export type RefusalReason =
  /** This account, its role or a workspace policy may not do this. */
  | "access"
  /** The account is no longer a member of this workspace. */
  | "membership"
  /** The server would not take the request as asked. */
  | "invalid"
  /** This server does not offer the operation. */
  | "unsupported";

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
  | { kind: "refused"; reason: RefusalReason }
  /** The session has expired or was never there, so the change was not taken; the next action is signing in. */
  | { kind: "signed-out" }
  /** An earlier run of the same command started but never reported a result. */
  | { kind: "prior-unknown" }
  /**
   * Never sent: the app holds changes while Dewee confirms which workspace is active.
   * Nothing happened on the server, so the person can decide again once it is confirmed.
   */
  | { kind: "paused" }
  /**
   * No reliable answer (network, timeout, server failure such as INTERNAL): state must
   * be re-checked. `notApplied` marks a reply the server flagged retryable (unavailable
   * or rate limited, but never an agent timeout), which says the change was not made; the
   * UI still re-checks before offering to decide again.
   */
  | { kind: "unknown"; notApplied?: boolean };

/**
 * Codes whose kind reads as final, or as "not applied", for a read, but which cannot say
 * that a side effect did not run. Each stays an unknown outcome, reconciled by the re-check:
 * - IDEMPOTENCY_KEY_REUSED: the key was already used for another request, so an earlier
 *   attempt with it ran; what it did is not known here.
 * - AGENT_TIMEOUT: the agent ran out of time, possibly after part of the work was done,
 *   even when the server flags the reply retryable.
 * - TENANT_NOT_FOUND: the workspace did not resolve. It is answered only at connect, so
 *   "Dewee can't find this item any more" would be the wrong claim.
 * None of these is listed for approve, deny or stop today; the mapping is a proposal that
 * keeps the first method or server that sends one from getting a final answer.
 */
const UNKNOWN_ON_EFFECT = new Set(["IDEMPOTENCY_KEY_REUSED", "AGENT_TIMEOUT", "TENANT_NOT_FOUND"]);

/**
 * The kinds a "sign in again" remediation may turn into an expired session: identity
 * refusals, where nothing was taken either way. Any other code keeps its own meaning, so
 * an INTERNAL, a conflict or an account switch is never reported as "Dewee didn't take this".
 */
const IDENTITY_REFUSALS: ReadonlySet<ErrorKind> = new Set<ErrorKind>(["signed-out", "denied", "not-member"]);

/** The error without its details, so the classifier reads only its code, flag and connection. */
function withoutDetails(err: unknown): unknown {
  if (err === null || typeof err !== "object") return err;
  return Object.fromEntries(Object.entries(err).filter(([key]) => key !== "details"));
}

/**
 * Explains a failed side effect with the shared classifier (`operation: "effect"`), so an
 * INTERNAL is never treated as retryable and its outcome is reconciled instead. `connection`
 * is the transport's state when the failure is handled: an ambiguous refusal on a
 * signed-out transport is an expired session. Anything not listed is "unknown", never
 * "confirmed", "refused" or "stale".
 */
export function sideEffectOutcome(err: unknown, connection: ConnectionState): SideEffectOutcome {
  const context = { connection, operation: "effect" } as const;
  const classified = classifyError(err, context);
  // A reauthenticate remediation counts only on an identity refusal; see `IDENTITY_REFUSALS`.
  const own = classified.kind === "signed-out" ? classifyError(withoutDetails(err), context) : classified;
  const c = IDENTITY_REFUSALS.has(own.kind) ? classified : own;
  // Raised by this client before anything is sent; see `WORKSPACE_UNCONFIRMED`.
  if (c.code === WORKSPACE_UNCONFIRMED) return { kind: "paused" };
  // Checked before the kind, so no flag or remediation turns one of these into a final answer.
  if (c.code !== undefined && UNKNOWN_ON_EFFECT.has(c.code)) return { kind: "unknown" };
  switch (c.kind) {
    case "signed-out":
      return { kind: "signed-out" };
    case "denied":
      return { kind: "refused", reason: "access" };
    case "not-member":
      return { kind: "refused", reason: "membership" };
    case "invalid":
      return { kind: "refused", reason: "invalid" };
    case "unsupported":
      return { kind: "refused", reason: "unsupported" };
    case "not-found":
      return { kind: "stale" };
    case "unavailable":
    case "rate-limited":
      // Only the server's own flag says the change was not made; the kind's default is a guess.
      return c.serverRetryable ? { kind: "unknown", notApplied: true } : { kind: "unknown" };
    case "unknown":
      // The classifier keeps the code of a conflict for the screen that owns the operation.
      // Proposed mapping: the published contract for these methods does not list this code,
      // so the copy for it stays hedged ("may not have finished").
      return c.code === "FAILED_PRECONDITION" ? { kind: "prior-unknown" } : { kind: "unknown" };
  }
}
