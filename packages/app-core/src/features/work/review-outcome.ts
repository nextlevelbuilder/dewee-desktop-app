import { type ConnectionState, closedReviewTask, relayCodeOf, TEAM_REVIEW_CLOSED } from "@dewee/core";
import { type SideEffectOutcome, sideEffectOutcome } from "./outcome";
import { parseTeamTask, type TeamTask } from "./parse-team";

/** Why a team task no longer takes a review: it left review first, or it has no retries left. */
export type ReviewClosedReason = "changed" | "no-retries";

/**
 * Outcome of approving or rejecting a team task, like `SideEffectOutcome`. `closed`: the server
 * refused before anything changed and answered the task as it stands, which `task` holds when this
 * app can read it.
 */
export type ReviewOutcome =
  | Exclude<SideEffectOutcome, { kind: "confirmed" } | { kind: "prior-unknown" }>
  | { kind: "confirmed"; task: TeamTask | null }
  | { kind: "closed"; reason?: ReviewClosedReason; task: TeamTask | null };

/** Explain a failed review with the shared side-effect rules, plus the closed review's own answer. */
export function reviewOutcome(err: unknown, connection: ConnectionState, teamId: string): ReviewOutcome {
  if (relayCodeOf(err) === TEAM_REVIEW_CLOSED) {
    const reason = (err as { details?: { reason?: unknown } }).details?.reason;
    const known: ReviewClosedReason | undefined =
      reason === "state_changed" ? "changed" : reason === "retry_budget_exhausted" ? "no-retries" : undefined;
    return { kind: "closed", ...(known ? { reason: known } : {}), task: parseTeamTask(closedReviewTask(err, teamId)) };
  }
  const outcome = sideEffectOutcome(err, connection);
  // A prior-run hold belongs to exec approvals; a review refusal this app cannot read is re-checked.
  return outcome.kind === "confirmed" || outcome.kind === "prior-unknown" ? { kind: "unknown" } : outcome;
}
