import {
  APPROVAL_CONFLICT_CODES,
  type ApproveBlockedReason,
  approveBlockedReasonOf,
  type ConnectionState,
  clientReasonOf,
  relayCodeOf,
} from "@dewee/core";
import { classifyEffect } from "../../shared/effect-failure";

/** Why the server refused a side effect, as the shared classifier explains it. */
export type RefusalReason =
  /** This account, its role or a workspace policy may not do this. */
  | "access"
  /** The account is no longer a member of this workspace. */
  | "membership"
  /** The server would not take the request as asked. */
  | "invalid"
  /** This server does not offer the operation. */
  | "unsupported"
  /**
   * Dewee answered that the request does not take this decision as sent, while it may still be
   * waiting (409 `approval_conflict` with `not_accepted`, or with no reason this app knows). The
   * answer names no cause, so sending the same decision again would be refused the same way.
   */
  | "not-accepted";

/**
 * Why an approval no longer takes a decision, as the server said. `withdrawn`: the workflow run it
 * belonged to was cancelled or ended, so Dewee withdrew it.
 */
export type StaleReason = "decided" | "expired" | "changed" | "withdrawn";

/**
 * Outcome of a security-sensitive side effect (approve, deny, stop). Decisions are
 * never optimistic: the UI shows "pending" until the server answers, and anything
 * other than an explicit confirmation is reconciled by refetching, never retried.
 */
export type SideEffectOutcome =
  /** The server confirmed the change. */
  | { kind: "confirmed" }
  /**
   * The item no longer exists or is no longer pending (already decided, expired, finished).
   * `reason`, when the server said: someone else decided first, it expired, the command
   * changed after it was reviewed, or its workflow run ended and it was withdrawn.
   */
  | { kind: "stale"; reason?: StaleReason }
  /**
   * The server refused: no authority, or the request cannot be taken as asked. `workflowReason`
   * comes only with `not-accepted`: the workflow named why it will not let this person approve
   * (409 `approval_conflict` with `requester_cannot_decide`, `draft_changed`, …), so the screen can
   * say why and what to do instead.
   */
  | { kind: "refused"; reason: RefusalReason; workflowReason?: ApproveBlockedReason }
  /**
   * Never sent: this app refused the request itself because it is not one the server takes (for
   * example a decision missing what the server needs). Nothing reached the server, so it must
   * never be shown as the server's refusal.
   */
  | { kind: "not-sent" }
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
 * Explains a failed side effect with the rules every lane shares (`classifyEffect`), so an
 * INTERNAL is never treated as retryable and its outcome is reconciled instead. `connection`
 * is the transport's state when the failure is handled: an ambiguous refusal on a
 * signed-out transport is an expired session. Anything not listed is "unknown", never
 * "confirmed", "refused" or "stale".
 */
export function sideEffectOutcome(err: unknown, connection: ConnectionState): SideEffectOutcome {
  if (clientReasonOf(err) === "incomplete-request") return { kind: "not-sent" };
  const conflict = approvalConflict(err);
  if (conflict) return conflict;
  const c = classifyEffect(err, connection);
  if (c.held) return { kind: "paused" };
  if (c.mayHaveRun) return { kind: "unknown" };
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

/** The code a host passed on for why a decision was refused (`details.reason`), if any. */
function reasonOf(err: unknown): string | undefined {
  const details = typeof err === "object" && err !== null ? (err as { details?: unknown }).details : undefined;
  const reason = typeof details === "object" && details !== null ? (details as { reason?: unknown }).reason : undefined;
  return typeof reason === "string" ? reason : undefined;
}

/**
 * A decision the approval no longer takes as asked (409 `approval_conflict` or `approval_expired`),
 * explained by the reason the server gave. The server answers it before anything runs, so nothing
 * here is an unknown outcome except a reused key, which is re-checked.
 */
function approvalConflict(err: unknown): SideEffectOutcome | undefined {
  const code = relayCodeOf(err);
  if (code === undefined || !APPROVAL_CONFLICT_CODES.has(code)) return undefined;
  const reason = reasonOf(err);
  if (code === "approval_expired" || reason === "expired") return { kind: "stale", reason: "expired" };
  const blocked = approveBlockedReasonOf(reason);
  if (blocked) return { kind: "refused", reason: "not-accepted", workflowReason: blocked };
  switch (reason) {
    case "already_decided":
      return { kind: "stale", reason: "decided" };
    case "command_changed":
      return { kind: "stale", reason: "changed" };
    case "approval_run_not_waiting":
      return { kind: "stale", reason: "withdrawn" };
    case "approval_prior_outcome_unknown":
      return { kind: "prior-unknown" };
    case "approve_not_allowed":
    case "confirmation_not_applicable":
      return { kind: "refused", reason: "invalid" };
    case "idempotency_key_reused":
      return { kind: "unknown" };
    default:
      // `not_accepted`, no reason (an older server) or one a host dropped as unknown (a newer
      // server's code): a definite refusal, answered before anything ran, so never "try again".
      return { kind: "refused", reason: "not-accepted" };
  }
}
