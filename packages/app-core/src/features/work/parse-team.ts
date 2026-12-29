import { clampPct, list, num, opt, rec, str, toDate, WireError } from "./wire";

/** Team tasks and run timeline items (snake_case, ISO-8601 times). */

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
      // No id fallback: a team without a name gets a neutral label in the UI.
      return r && id ? { id, name: str(r.name) } : null;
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

/** The run's trace, when the server named one this person may open; empty otherwise. */
export function parseTimelineTraceId(payload: unknown): string {
  const id = rec(payload)?.traceId;
  return typeof id === "string" ? id : "";
}

/** Whether the run has steps past the ones read: the hosts' `more`, from the server's `has_more`. */
export function parseTimelineMore(payload: unknown): boolean {
  return rec(payload)?.more === true;
}
