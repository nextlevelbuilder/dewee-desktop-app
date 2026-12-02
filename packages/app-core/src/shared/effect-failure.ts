import { type ClassifiedError, type ConnectionState, classifyError, type ErrorKind } from "@dewee/core";
import { WORKSPACE_UNCONFIRMED } from "../shell/app-status";

/**
 * Codes whose kind reads as final, or as "not applied", for a read, but which cannot say
 * that a side effect did not run. Each stays an unknown outcome, reconciled by a re-check:
 * - IDEMPOTENCY_KEY_REUSED: the key was already used for another request, so an earlier
 *   attempt with it ran; what it did is not known here.
 * - AGENT_TIMEOUT: the agent ran out of time, possibly after part of the work was done,
 *   even when the server flags the reply retryable.
 * - TENANT_NOT_FOUND: the workspace did not resolve. It is answered only at connect, so
 *   "Dewee can't find this item any more" would be the wrong claim.
 * None of these is listed for the client's side effects today; the mapping is a proposal
 * that keeps the first method or server that sends one from getting a final answer.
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
 * A failed side effect as every lane reads it: the shared classifier with
 * `operation: "effect"`, so an INTERNAL is never retryable, and `connection` the
 * transport's state when the failure is handled. A reauthenticate remediation counts only
 * on an identity refusal (`IDENTITY_REFUSALS`).
 * - `held`: refused by this client before anything was sent (`WORKSPACE_UNCONFIRMED`).
 * - `mayHaveRun`: a code that can never say the effect did not run (`UNKNOWN_ON_EFFECT`), or
 *   a rate limit (RATE_LIMITED, RESOURCE_EXHAUSTED) the server did not flag retryable: only
 *   that flag says nothing happened, so without it the outcome is reconciled before any
 *   retry. Checked before the kind, so no flag or remediation turns one into a final answer.
 */
export function classifyEffect(err: unknown, connection: ConnectionState): ClassifiedError & { held: boolean; mayHaveRun: boolean } {
  const context = { connection, operation: "effect" } as const;
  const classified = classifyError(err, context);
  const own = classified.kind === "signed-out" ? classifyError(withoutDetails(err), context) : classified;
  const c = IDENTITY_REFUSALS.has(own.kind) ? classified : own;
  const mayHaveRun = (c.code !== undefined && UNKNOWN_ON_EFFECT.has(c.code)) || (c.kind === "rate-limited" && !c.serverRetryable);
  return { ...c, held: c.code === WORKSPACE_UNCONFIRMED, mayHaveRun };
}
