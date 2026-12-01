import type { Approval, NativeState, NativeTask } from "./parse";
import type { TeamStatus, TeamTask } from "./parse-team";

/**
 * Task board model: every server status maps to exactly one column and one
 * labelled status. Unknown strings land in "unknown" with a neutral chip and are
 * never dropped.
 */
export type ColumnId = "waiting" | "running" | "review" | "done";
export const COLUMNS: ColumnId[] = ["waiting", "running", "review", "done"];

export type CardStatus =
  | "approval"
  | "needs-human"
  | "blocked"
  | "failed"
  | "stale"
  | "outcome-unknown"
  | "unknown"
  | "queued"
  | "running"
  | "review"
  | "completed"
  | "stopped";

export type Tone = "accent" | "ok" | "warn" | "bad" | "neutral";

export const STATUS_VIEW: Record<CardStatus, { column: ColumnId; tone: Tone }> = {
  approval: { column: "waiting", tone: "warn" },
  "needs-human": { column: "waiting", tone: "warn" },
  blocked: { column: "waiting", tone: "bad" },
  failed: { column: "waiting", tone: "bad" },
  stale: { column: "waiting", tone: "warn" },
  "outcome-unknown": { column: "waiting", tone: "warn" },
  unknown: { column: "waiting", tone: "neutral" },
  queued: { column: "running", tone: "neutral" },
  running: { column: "running", tone: "accent" },
  review: { column: "review", tone: "neutral" },
  completed: { column: "done", tone: "ok" },
  stopped: { column: "done", tone: "neutral" },
};

const NATIVE_STATUS: Record<NativeState, CardStatus> = {
  running: "running",
  needs_human: "needs-human",
  completed: "completed",
  failed: "failed",
  stopped: "stopped",
  outcome_unknown: "outcome-unknown",
  unknown: "unknown",
};

const TEAM_STATUS: Record<TeamStatus, CardStatus> = {
  pending: "queued",
  in_progress: "running",
  completed: "completed",
  blocked: "blocked",
  failed: "failed",
  in_review: "review",
  cancelled: "stopped",
  stale: "stale",
  unknown: "unknown",
};

export interface BoardCard {
  key: string;
  source: "approval" | "native" | "team";
  /** Server id of the approval or task (never shown as primary text). */
  id: string;
  teamId?: string;
  ref?: string;
  title: string;
  status: CardStatus;
  progress?: number;
  step?: string;
  agentKey?: string;
  expiresAt?: Date | null;
  updatedAt: Date | null;
}

export type Board = Record<ColumnId, BoardCard[]>;

export interface BoardInput {
  approvals: Approval[];
  native: NativeTask[];
  team: TeamTask[];
  /** When set, team tasks are limited to those assigned to this user. */
  mineUserId?: string;
}

export function approvalCard(a: Approval): BoardCard {
  return {
    key: `a:${a.id}`,
    source: "approval",
    id: a.id,
    title: a.summary,
    status: "approval",
    expiresAt: a.expiresAt,
    updatedAt: a.createdAt,
  };
}

export function nativeCard(t: NativeTask): BoardCard {
  const status = NATIVE_STATUS[t.state];
  return {
    key: `n:${t.id}`,
    source: "native",
    id: t.id,
    title: t.subject,
    status,
    progress: status === "running" ? t.progress : undefined,
    step: t.step,
    agentKey: t.agentKey,
    updatedAt: t.updatedAt,
  };
}

export function teamCard(t: TeamTask): BoardCard {
  const status = TEAM_STATUS[t.status];
  return {
    key: `t:${t.id}`,
    source: "team",
    id: t.id,
    teamId: t.teamId,
    ref: t.ref,
    title: t.subject,
    status,
    progress: status === "running" ? t.progress : undefined,
    step: t.step,
    agentKey: t.ownerAgentKey,
    updatedAt: t.updatedAt,
  };
}

const newestFirst = (a: BoardCard, b: BoardCard) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0);

export function buildBoard({ approvals, native, team, mineUserId }: BoardInput): Board {
  const board: Board = { waiting: [], running: [], review: [], done: [] };
  const teamCards = mineUserId === undefined ? team : team.filter((t) => t.assigneeUserId === mineUserId);
  const cards = [...approvals.map(approvalCard), ...native.map(nativeCard), ...teamCards.map(teamCard)];
  for (const card of cards) board[STATUS_VIEW[card.status].column].push(card);
  for (const col of COLUMNS) board[col].sort(newestFirst);
  return board;
}

export function boardSize(board: Board): number {
  return COLUMNS.reduce((n, c) => n + board[c].length, 0);
}

/**
 * Inbox tabs for the caller's own tasks: a task that needs a person or whose
 * outcome must be reconciled needs me; running work waits on others; the rest is done.
 */
export function splitInboxTasks(tasks: NativeTask[]): { needsMe: NativeTask[]; waiting: NativeTask[]; done: NativeTask[] } {
  const out = { needsMe: [] as NativeTask[], waiting: [] as NativeTask[], done: [] as NativeTask[] };
  for (const t of tasks) {
    if (t.state === "needs_human" || t.state === "outcome_unknown") out.needsMe.push(t);
    else if (t.state === "running") out.waiting.push(t);
    else out.done.push(t);
  }
  return out;
}
