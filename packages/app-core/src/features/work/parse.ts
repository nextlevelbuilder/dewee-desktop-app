import { clampPct, list, opt, rec, str, toDate, WireError } from "./wire";

/**
 * Approvals and the caller's own (native) tasks. Approvals are camelCase with
 * epoch-millisecond times; tasks are snake_case with ISO-8601 times.
 */

// ---- exec.approval.list ----------------------------------------------------

export interface Approval {
  id: string;
  /** Redacted one-line summary of what will run. */
  summary: string;
  /** Full redacted command; empty when the server cannot show it faithfully. */
  command: string;
  /** False when the full command is not available: approve is refused server-side. */
  canApprove: boolean;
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
  /** Why the agent asks, in its own words, when it said. */
  requestReason?: string;
  /** What the agent says the command will change, when it said. */
  expectedEffects?: string;
  /** Who asked, as the server's user id (no name is served with it). */
  requesterUserId?: string;
}

export function parseApproval(v: unknown): Approval | null {
  const r = rec(v);
  const id = r ? str(r.id) : "";
  if (!r || !id) return null;
  const command = str(r.command);
  return {
    id,
    summary: str(r.commandSummary) || command,
    command,
    canApprove: r.approveAllowed === true && command !== "",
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
    requestReason: opt(r.requestReason),
    expectedEffects: opt(r.expectedEffects),
    requesterUserId: opt(r.requesterUserId),
  };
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
