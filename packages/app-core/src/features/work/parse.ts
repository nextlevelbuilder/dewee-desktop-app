/**
 * Boundary parsing for the work and approval RPC methods. Gateway payloads are
 * untrusted input: every field is read defensively and mapped to a small domain
 * shape. Approvals use camelCase with epoch-millisecond times; tasks and run
 * timeline items use snake_case with ISO-8601 times.
 */

type Rec = Record<string, unknown>;

export class WireError extends Error {
  constructor(what: string) {
    super(`Unexpected response shape: ${what}`);
    this.name = "WireError";
  }
}

const rec = (v: unknown): Rec | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const opt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Accepts epoch milliseconds or an ISO string; anything else is null. */
export function toDate(v: unknown): Date | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v);
  if (typeof v === "string" && v !== "") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function list(payload: unknown, key: string): unknown[] {
  const r = rec(payload);
  const items = r?.[key];
  if (!Array.isArray(items)) throw new WireError(key);
  return items;
}

const clampPct = (v: unknown) => Math.max(0, Math.min(100, Math.round(num(v))));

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
  };
}

export function parseApprovalList(payload: unknown): Approval[] {
  return list(payload, "pending")
    .map(parseApproval)
    .filter((a): a is Approval => a !== null);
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
  sessionKey?: string;
  traceId?: string;
  result?: string;
  stoppedReason?: string;
  createdAt: Date | null;
  updatedAt: Date | null;
  completedAt: Date | null;
}

function nativeState(display: unknown, status: unknown): NativeState {
  const d = str(display);
  if ((NATIVE_STATES as readonly string[]).includes(d)) return d as NativeState;
  // Older servers send only the raw status.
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

// ---- teams.list / teams.tasks.* ---------------------------------------------

export interface Team {
  id: string;
  name: string;
}

export function parseTeamList(payload: unknown): Team[] {
  return list(payload, "teams")
    .map((v) => {
      const r = rec(v);
      const id = r ? str(r.id) : "";
      return r && id ? { id, name: str(r.name) || id } : null;
    })
    .filter((t): t is Team => t !== null);
}

export const TEAM_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "blocked",
  "failed",
  "in_review",
  "cancelled",
  "stale",
  "unknown",
] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];

export interface TeamTask {
  id: string;
  teamId: string;
  /** Human reference such as "T-142", when the server assigns one. */
  ref?: string;
  subject: string;
  description?: string;
  status: TeamStatus;
  progress: number;
  step?: string;
  ownerAgentKey?: string;
  assigneeUserId?: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export function parseTeamTask(v: unknown): TeamTask | null {
  const r = rec(v);
  const id = r ? str(r.id) : "";
  if (!r || !id) return null;
  const s = str(r.status);
  return {
    id,
    teamId: str(r.team_id),
    ref: opt(r.identifier),
    subject: str(r.subject),
    description: opt(r.description),
    status: (TEAM_STATUSES as readonly string[]).includes(s) ? (s as TeamStatus) : "unknown",
    progress: clampPct(r.progress_percent),
    step: opt(r.progress_step),
    ownerAgentKey: opt(r.owner_agent_key),
    assigneeUserId: opt(r.assignee_user_id),
    createdAt: toDate(r.created_at),
    updatedAt: toDate(r.updated_at),
  };
}

export function parseTeamTaskList(payload: unknown): TeamTask[] {
  return list(payload, "tasks")
    .map(parseTeamTask)
    .filter((t): t is TeamTask => t !== null);
}

export function parseTeamTaskOne(payload: unknown): TeamTask {
  const t = parseTeamTask(rec(payload)?.task);
  if (!t) throw new WireError("team task");
  return t;
}

// ---- run.timeline.get ----------------------------------------------------------

export interface TimelineItem {
  id: string;
  seq: number;
  type: string;
  status?: string;
  title?: string;
  preview?: string;
  toolName?: string;
  toolCallId?: string;
  createdAt: Date | null;
}

/** Item `content` is never read: only the bounded title and preview are shown. */
export function parseTimeline(payload: unknown): TimelineItem[] {
  return list(payload, "items")
    .map((v): TimelineItem | null => {
      const r = rec(v);
      const id = r ? str(r.id) : "";
      if (!r || !id) return null;
      return {
        id,
        seq: num(r.seq),
        type: str(r.item_type),
        status: opt(r.status),
        title: opt(r.title),
        preview: opt(r.preview),
        toolName: opt(r.tool_name),
        toolCallId: opt(r.tool_call_id),
        createdAt: toDate(r.created_at),
      };
    })
    .filter((t): t is TimelineItem => t !== null);
}
