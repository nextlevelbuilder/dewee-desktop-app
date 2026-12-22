import { type ClientMethod, type FixtureHandler, RpcError } from "@dewee/core";

/**
 * DEMO DATA for the fictional bookstore workspace. Handlers answer with the same
 * wire shapes the Gateway uses, so live parsing is exercised. Business framing the
 * wire does not carry (amounts, rooms, display names) lives in the separate
 * `DEMO_*_CONTEXT` maps and is rendered only when the runtime is a demo.
 */

const MIN = 60_000;
const iso = (offsetMin: number) => new Date(Date.now() + offsetMin * MIN).toISOString();
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rec = (v: unknown) => (v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {});

const pending = new Map<string, Record<string, unknown>>([
  [
    "demo-apv-142",
    {
      id: "demo-apv-142",
      commandSummary: "Send restock quote to Sách Bình Minh",
      command: 'python scripts/send_quote.py --quote T-142 --to "Sách Bình Minh" --attach quote-T142.pdf',
      approveAllowed: true,
      agentId: "demo-agent-quote",
      riskClass: "external_send",
      status: "pending",
      createdAt: Date.now() - 20 * MIN,
      expiresAt: Date.now() + 95 * MIN,
      workingDirectory: "workspace/quotes",
      matchedRule: "Emails to suppliers need approval",
      durable: true,
    },
  ],
]);

export const DEMO_APPROVAL_CONTEXT: Record<string, { agent: string; ref: string; room: string; amountVnd?: number }> = {
  "demo-apv-142": { agent: "Quote Agent", ref: "T-142", room: "ops-đơn-hàng", amountVnd: 142_500_000 },
};

interface DemoNative {
  task_id: string;
  status: string;
  display_state: string;
  subject: string;
  parent_agent_key: string;
  session_key: string;
  /** Proposed field (not sent by current servers): the task's own run id. */
  run_id?: string;
  progress_percent: number;
  progress_step?: string;
  trace: { trace_id: string };
  created_at: string;
  updated_at: string;
  completed_at?: string;
  stopped_reason?: string;
}

const native: DemoNative[] = [
  {
    task_id: "demo-t142",
    status: "running",
    display_state: "running",
    subject: "Restock quote · 500 copies",
    parent_agent_key: "quote-agent",
    session_key: "demo-session-142",
    run_id: "demo-run-142",
    progress_percent: 60,
    progress_step: "Waiting on your input (3 of 5)",
    trace: { trace_id: "tr_8f2a41c0" },
    created_at: iso(-45),
    updated_at: iso(-3),
  },
  {
    task_id: "demo-t148",
    status: "running",
    display_state: "running",
    subject: "Fix combo cart double discount",
    parent_agent_key: "code-agent",
    session_key: "demo-session-148",
    progress_percent: 70,
    progress_step: "Running tests",
    trace: { trace_id: "tr_91bd07e2" },
    created_at: iso(-90),
    updated_at: iso(-6),
  },
  {
    task_id: "demo-t137",
    status: "failed",
    display_state: "failed",
    subject: "Sync price list from supplier sheet",
    parent_agent_key: "super-agent",
    session_key: "demo-session-137",
    progress_percent: 30,
    progress_step: "Sheet access expired",
    trace: { trace_id: "tr_6aa9d113" },
    created_at: iso(-300),
    updated_at: iso(-240),
  },
];

/** Presentation context keyed by task id (native or team). */
export const DEMO_TASK_CONTEXT: Record<
  string,
  { agent?: string; ref?: string; forYou?: boolean; durable?: boolean; devbox?: boolean; acceptedBy?: string }
> = {
  "demo-t142": { agent: "Quote Agent", ref: "T-142", forYou: true, durable: true },
  "demo-t148": { agent: "Code Agent", ref: "T-148", devbox: true },
  "demo-t137": { agent: "Super Agent", ref: "T-137", forYou: true },
  "demo-tt-139": { acceptedBy: "Quản lý kho" },
};

/** Sample acceptance metrics (no client method serves metrics yet). */
export const DEMO_METRICS = {
  acceptedThisWeek: 12,
  medianToAccept: { en: "2 h 10 m", vi: "2 giờ 10 phút" },
};

const teams = [
  { id: "demo-team-ops", name: "Vận hành cửa hàng", status: "active" },
  { id: "demo-team-mkt", name: "Marketing Tết", status: "active" },
];

const teamTask = (
  id: string,
  team_id: string,
  identifier: string,
  subject: string,
  status: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  team_id,
  identifier,
  subject,
  status,
  created_at: iso(-600),
  updated_at: iso(-30),
  ...extra,
});

const teamTasks: Record<string, Record<string, unknown>[]> = {
  "demo-team-ops": [
    teamTask("demo-tt-146", "demo-team-ops", "T-146", "Reconnect Zalo OA", "blocked", { assignee_user_id: "demo-duy" }),
    teamTask("demo-tt-140", "demo-team-ops", "T-140", "Weekly bestseller report", "in_review", {
      owner_agent_key: "super-agent",
      assignee_user_id: "demo-duy",
    }),
    teamTask("demo-tt-150", "demo-team-ops", "T-150", "Prepare Tết combo listing", "pending", { owner_agent_key: "super-agent" }),
    teamTask("demo-tt-139", "demo-team-ops", "T-139", "Inventory count · Kho HCM", "completed", { updated_at: iso(-200) }),
  ],
  "demo-team-mkt": [
    teamTask("demo-tt-145", "demo-team-mkt", "T-145", "Pick warehouse for Tết combo", "in_progress", {
      owner_agent_key: "super-agent",
      progress_percent: 50,
    }),
  ],
};

const timelines: Record<string, Record<string, unknown>[]> = {
  "demo-run-142": [
    { id: "i1", seq: 1, item_type: "run.status", status: "running", created_at: iso(-45) },
    {
      id: "i2",
      seq: 2,
      item_type: "tool.call",
      title: "Read stock",
      tool_name: "stock.read",
      tool_call_id: "c1",
      preview: "Kho hàng mini-app",
    },
    { id: "i3", seq: 3, item_type: "tool.result", tool_call_id: "c1", status: "completed", preview: "Kho hàng mini-app · 0.8 s" },
    {
      id: "i4",
      seq: 4,
      item_type: "tool.call",
      title: "Price list",
      tool_name: "get_range",
      tool_call_id: "c2",
      preview: "MCP sheets · get_range",
    },
    { id: "i5", seq: 5, item_type: "tool.result", tool_call_id: "c2", status: "completed" },
    { id: "i6", seq: 6, item_type: "activity", title: "Needs input", preview: "MCP form · waiting on you", status: "waiting" },
  ],
};

function findNative(params: unknown): DemoNative {
  const t = native.find((n) => n.task_id === rec(params).taskId);
  if (!t) throw new RpcError({ code: "NOT_FOUND", message: "Task not found" });
  return t;
}

/** Decide a sample team task in review; one that already left review is refused, as the server does. */
async function reviewTeamTask(params: unknown, status: "completed" | "cancelled") {
  await delay(700);
  const { teamId, taskId } = rec(params);
  const task = teamTasks[String(teamId ?? "")]?.find((t) => t.id === taskId);
  if (!task) throw new RpcError({ code: "NOT_FOUND", message: "Task not found" });
  if (task.status !== "in_review") {
    throw new RpcError({
      code: "FAILED_PRECONDITION",
      message: "The task is no longer in review",
      details: { relayCode: "action_closed", reason: "state_changed", task },
    });
  }
  Object.assign(task, { status, updated_at: iso(0) });
  return { reviewed: true, task };
}

export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {
  "exec.approval.list": () => ({ pending: [...pending.values()] }),
  "exec.approval.decided": () => ({ decided: [] }),
  "exec.approval.approve": async (params) => {
    await delay(700);
    const id = String(rec(params).id ?? "");
    if (!pending.delete(id)) throw new RpcError({ code: "NOT_FOUND", message: "Approval not found or already decided" });
    return { resolved: true, decision: "allow-once" };
  },
  "exec.approval.deny": async (params) => {
    await delay(700);
    const { id, reason } = rec(params);
    if (typeof reason !== "string" || reason.trim() === "") throw new RpcError({ code: "INVALID_REQUEST", message: "reason is required" });
    if (!pending.delete(String(id ?? ""))) throw new RpcError({ code: "NOT_FOUND", message: "Approval not found or already decided" });
    return { resolved: true, decision: "deny" };
  },
  "native_task.list": () => ({ tasks: native, count: native.length }),
  "native_task.get": (params) => findNative(params),
  "native_task.stop": async (params) => {
    await delay(700);
    const t = findNative(params);
    if (t.status === "running")
      Object.assign(t, { status: "cancelled", display_state: "stopped", stopped_reason: "Stopped by you", updated_at: iso(0) });
    return t;
  },
  "teams.list": () => ({ teams, count: teams.length }),
  "teams.tasks.list": (params) => {
    const tasks = teamTasks[String(rec(params).teamId ?? "")];
    if (!tasks) throw new RpcError({ code: "INVALID_REQUEST", message: "Unknown team" });
    return { tasks, count: tasks.length };
  },
  "teams.tasks.get": (params) => {
    const { teamId, taskId } = rec(params);
    const task = teamTasks[String(teamId ?? "")]?.find((t) => t.id === taskId);
    if (!task) throw new RpcError({ code: "NOT_FOUND", message: "Task not found" });
    return { task, comments: [], events: [], attachments: [] };
  },
  "teams.tasks.approve": (params) => reviewTeamTask(params, "completed"),
  "teams.tasks.reject": (params) => reviewTeamTask(params, "cancelled"),
  "run.timeline.get": (params) => {
    const runId = String(rec(params).runId ?? "");
    return { runId, items: timelines[runId] ?? [], limit: 200, offset: 0 };
  },
};
