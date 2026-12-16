import { type ApproveBlockedReason, approveBlockedReasonOf, isApprovalId, isWorkflowApprovalType } from "@dewee/core";
import { clampPct, list, opt, rec, str, toDate, WireError } from "./wire";

/**
 * Approvals and the caller's own (native) tasks. Approvals are camelCase with
 * epoch-millisecond times; tasks are snake_case with ISO-8601 times.
 */

// ---- exec.approval.list ----------------------------------------------------

/**
 * What a workflow approval is about, from the evidence the server records with it. A workflow's
 * approval node records its workflow, version, run and step; a publish records the workflow, how
 * many steps it has, which of them have side effects, and the agent that asked when one did. No
 * workflow name is served for a step: the approval's title is the step's own.
 */
export interface WorkflowApproval {
  kind: "step" | "publish";
  workflowId?: string;
  version?: string;
  runId?: string;
  /** The step's id in the workflow (an approval node). */
  step?: string;
  /** How many steps the draft to publish has. */
  stepCount?: string;
  /** The draft's steps that act outside the workflow, comma-separated as served. */
  sideEffectSteps?: string;
  /** The agent that asked to publish, when an agent did. */
  requestedByAgentId?: string;
}

export interface Approval {
  /**
   * The id a chat card and the Inbox both name this approval by: the external id when the
   * server sends one (`exec-…`, `wfnode:…`), otherwise the row id.
   */
  id: string;
  /**
   * The approval's row id, when the server sent one. A decision is addressed by it, since the
   * server resolves it for every approval type; `id` is sent only when there is none.
   */
  rowId?: string;
  /** Redacted one-line summary of what will run, or a workflow approval's title. */
  summary: string;
  /** Full redacted command; empty when the server cannot show it faithfully, and for a workflow approval. */
  command: string;
  /**
   * The server's `approve_allowed`. A command's approval also needs its full command shown; a
   * workflow approval has none and follows the server alone.
   */
  canApprove: boolean;
  /**
   * Why the workflow withholds approve from this person, when the server said with a code this app
   * knows (`approve_blocked_reason`): only set while approve is not allowed. Deny stays possible.
   */
  approveBlockedReason?: ApproveBlockedReason;
  /** The server's `approval_type` (`exec_shell`, `workflow_node`, `workflow_publish`, …); empty when not sent. */
  approvalType: string;
  /** Set for a workflow approval (`workflow_node` or `workflow_publish`). */
  workflow?: WorkflowApproval;
  agentId: string;
  riskClass: string;
  status: string;
  createdAt: Date | null;
  expiresAt: Date | null;
  cwd?: string;
  rule?: string;
  durable: boolean;
  /**
   * The command as the person reviewed it, sent back with a decision so the server refuses it
   * when the command changed since. Empty when the server sent none.
   */
  commandHash: string;
  /**
   * False when this person may follow the request but not decide it: the server listed it as one
   * they asked for, not among the workspace's requests a decider reads. The server still checks
   * every decision.
   */
  canDecide: boolean;
  /** The server says the request expired (its own clock, not this device's). */
  expired: boolean;
  /**
   * False when the server says nobody can decide the request any more (`actionable: false`).
   * Absent means the server did not say, and expiry alone decides.
   */
  actionable: boolean;
  /** Why the agent asks, in its own words, when it said. */
  requestReason?: string;
  /** What the agent says the command will change, when it said. */
  expectedEffects?: string;
  /** Who asked, as the server's user id (no name is served with it). */
  requesterUserId?: string;
}

/**
 * Who asked, as far as the served fields say: an agent when the server names one (`agent_id`, or
 * the agent a publish records), a person when only their user id is served, otherwise unknown.
 */
export type Requester = "agent" | "person" | "unknown";

export function requesterOf(a: Pick<Approval, "agentId" | "requesterUserId" | "workflow">): Requester {
  if (a.agentId || a.workflow?.requestedByAgentId) return "agent";
  if (a.requesterUserId) return "person";
  return "unknown";
}

function workflowOf(type: string, evidence: unknown): WorkflowApproval | undefined {
  if (!isWorkflowApprovalType(type)) return undefined;
  const e = rec(evidence) ?? {};
  return {
    kind: type === "workflow_publish" ? "publish" : "step",
    workflowId: opt(e.workflow_id),
    version: opt(e.version),
    runId: opt(e.run_id),
    step: opt(e.node_id),
    stepCount: opt(e.node_count),
    sideEffectSteps: opt(e.side_effect_nodes),
    requestedByAgentId: opt(e.requested_by_agent_id),
  };
}

export function parseApproval(v: unknown): Approval | null {
  const r = rec(v);
  const id = r ? str(r.id) : "";
  if (!r || !id) return null;
  const command = str(r.command);
  const approvalType = str(r.approvalType);
  const workflow = workflowOf(approvalType, r.evidence);
  const canApprove = r.approveAllowed === true && (command !== "" || workflow !== undefined);
  const blocked = r.approveAllowed === true ? undefined : approveBlockedReasonOf(r.approveBlockedReason);
  return {
    id,
    ...(isApprovalId(r.rowId) ? { rowId: r.rowId } : {}),
    summary: str(r.commandSummary) || command,
    command,
    canApprove,
    ...(blocked ? { approveBlockedReason: blocked } : {}),
    approvalType,
    ...(workflow ? { workflow } : {}),
    agentId: str(r.agentId),
    riskClass: str(r.riskClass),
    status: str(r.status) || "pending",
    createdAt: toDate(r.createdAt),
    expiresAt: toDate(r.expiresAt),
    cwd: opt(r.workingDirectory),
    rule: opt(r.matchedRule),
    durable: r.durable === true,
    commandHash: str(r.commandHash),
    canDecide: r.canDecide !== false,
    expired: r.expired === true || r.status === "expired",
    actionable: r.actionable !== false,
    requestReason: opt(r.requestReason),
    expectedEffects: opt(r.expectedEffects),
    requesterUserId: opt(r.requesterUserId),
  };
}

/**
 * Whether a request can still be decided at `now`: the server has not expired it or said it can
 * no longer be acted on, and its expiry time has not passed on this device. A list read with
 * `status=pending` can still hold requests that ran out of time, which the server reports as
 * expired; those are not waiting for anyone.
 */
export function isActionableNow(a: Pick<Approval, "expired" | "actionable" | "expiresAt">, now: number): boolean {
  return !a.expired && a.actionable && !(a.expiresAt && a.expiresAt.getTime() <= now);
}

export function parseApprovalList(payload: unknown): Approval[] {
  return list(payload, "pending")
    .map(parseApproval)
    .filter((a): a is Approval => a !== null);
}

/**
 * Whether a list answer says the server holds more items than it carries (`more`), so a screen
 * can say the list is cut off. Absent means no.
 */
export function listHasMore(payload: unknown): boolean {
  return rec(payload)?.more === true;
}

/** A decision is confirmed only by an explicit `resolved: true` answer. */
export function isResolved(payload: unknown): boolean {
  return rec(payload)?.resolved === true;
}

// ---- exec.approval.decided ---------------------------------------------------

/** A request's outcome as the server serves it: approved, denied or ran out of time. */
export type DecidedStatus = "approved" | "denied" | "expired";
const DECIDED_STATUSES: readonly string[] = ["approved", "denied", "expired"];

/**
 * What happened after an approval, as the server's `display_state` says it. Only an approved
 * request has more to say (whether what it allowed ran); the server reports a denied or expired
 * one as `stopped`, which its status already says. Empty from an older runtime.
 */
export type ApprovedFollowUp = "running" | "completed" | "failed" | "outcome_unknown";
const FOLLOW_UPS: readonly string[] = ["running", "completed", "failed", "outcome_unknown"];

/**
 * One of this person's own requests that is no longer waiting, exactly as the server serves it:
 * nothing here is inferred from this device's clock.
 */
export interface DecidedApproval {
  /** The id the Inbox names the approval by (`Approval.id`). */
  id: string;
  rowId?: string;
  summary: string;
  approvalType: string;
  workflow?: WorkflowApproval;
  status: DecidedStatus;
  /** The server's `display_state`, kept as sent; empty from an older runtime. */
  displayState: string;
  /** What happened after an approval, when the server said; see `ApprovedFollowUp`. */
  followUp?: ApprovedFollowUp;
  /** The reason the decider gave, shown only to the person who asked (this read is theirs only). */
  decisionReason?: string;
  /** The server's `execution_outcome`, kept as sent for technical details. */
  executionOutcome?: string;
  /** When it was decided; null when the server has no decision time (an expired request). */
  resolvedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date | null;
}

export function parseDecidedApproval(v: unknown): DecidedApproval | null {
  const r = rec(v);
  const id = r ? str(r.id) : "";
  const status = r ? str(r.status) : "";
  if (!r || !id || !DECIDED_STATUSES.includes(status)) return null;
  const approvalType = str(r.approvalType);
  const workflow = workflowOf(approvalType, r.evidence);
  const displayState = str(r.displayState);
  return {
    id,
    ...(isApprovalId(r.rowId) ? { rowId: r.rowId } : {}),
    summary: str(r.commandSummary) || str(r.command),
    approvalType,
    ...(workflow ? { workflow } : {}),
    status: status as DecidedStatus,
    displayState,
    ...(status === "approved" && FOLLOW_UPS.includes(displayState) ? { followUp: displayState as ApprovedFollowUp } : {}),
    decisionReason: opt(r.decisionReason),
    executionOutcome: opt(r.executionOutcome),
    resolvedAt: toDate(r.resolvedAt),
    expiresAt: toDate(r.expiresAt),
    createdAt: toDate(r.createdAt),
  };
}

/** The person's own decided requests (`{decided}`), in the order the host sends them (newest outcome first). */
export function parseDecidedList(payload: unknown): DecidedApproval[] {
  return list(payload, "decided")
    .map(parseDecidedApproval)
    .filter((a): a is DecidedApproval => a !== null);
}

// ---- native_task.* -----------------------------------------------------------

export const NATIVE_STATES = ["running", "needs_human", "completed", "failed", "stopped", "outcome_unknown", "unknown"] as const;
export type NativeState = (typeof NATIVE_STATES)[number];

export interface NativeTask {
  id: string;
  subject: string;
  description?: string;
  state: NativeState;
  progress: number;
  step?: string;
  agentKey?: string;
  /** Session the task was started from (the conversation, not the task's own run). */
  sessionKey?: string;
  /**
   * Proposed: the task's own run id. Current servers do not send it, so the run
   * timeline is requested only when it is present.
   */
  runId?: string;
  traceId?: string;
  result?: string;
  stoppedReason?: string;
  createdAt: Date | null;
  updatedAt: Date | null;
  completedAt: Date | null;
}

/**
 * `display_state` is the task contract's user-facing state and wins when present.
 * The raw `status` is mapped only as a fallback for servers that omit it.
 */
function nativeState(display: unknown, status: unknown): NativeState {
  const d = str(display);
  if ((NATIVE_STATES as readonly string[]).includes(d)) return d as NativeState;
  switch (str(status)) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
    default:
      return "unknown";
  }
}

export function parseNativeTask(v: unknown): NativeTask | null {
  const r = rec(v);
  const id = r ? str(r.task_id) : "";
  if (!r || !id) return null;
  return {
    id,
    subject: str(r.subject),
    description: opt(r.description),
    state: nativeState(r.display_state, r.status),
    progress: clampPct(r.progress_percent),
    step: opt(r.progress_step),
    agentKey: opt(r.parent_agent_key),
    sessionKey: opt(r.session_key),
    runId: opt(r.run_id),
    traceId: opt(rec(r.trace)?.trace_id),
    result: opt(r.result),
    stoppedReason: opt(r.stopped_reason) ?? opt(r.termination_reason),
    createdAt: toDate(r.created_at),
    updatedAt: toDate(r.updated_at),
    completedAt: toDate(r.completed_at),
  };
}

export function parseNativeTaskList(payload: unknown): NativeTask[] {
  return list(payload, "tasks")
    .map(parseNativeTask)
    .filter((t): t is NativeTask => t !== null);
}

export function parseNativeTaskOne(payload: unknown): NativeTask {
  const t = parseNativeTask(payload);
  if (!t) throw new WireError("native task");
  return t;
}
