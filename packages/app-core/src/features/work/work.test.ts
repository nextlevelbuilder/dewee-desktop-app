import { RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { boardSize, buildBoard, COLUMNS, STATUS_VIEW, splitInboxTasks } from "./board";
import { formatWhen } from "./format";
import { stopOutcome } from "./hooks";
import { classifyError } from "./outcome";
import { isResolved, NATIVE_STATES, parseApprovalList, parseNativeTask, parseNativeTaskList } from "./parse";
import { parseTeamList, parseTeamTask, parseTeamTaskList, parseTimeline, TEAM_STATUSES } from "./parse-team";
import { loadErrorKind } from "./parts";
import { buildRunView } from "./timeline";
import { toDate, WireError } from "./wire";

describe("approval parsing", () => {
  const row = {
    id: "a1",
    commandSummary: "send quote",
    command: "python send.py",
    approveAllowed: true,
    agentId: "ag",
    riskClass: "shell_exec",
    status: "pending",
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_600_000,
    durable: true,
  };

  it("maps camelCase fields and epoch-ms times", () => {
    const [a] = parseApprovalList({ pending: [row] });
    expect(a).toMatchObject({ id: "a1", summary: "send quote", canApprove: true, durable: true });
    expect(a?.expiresAt?.getTime()).toBe(1_700_000_600_000);
  });

  it("cannot approve without the full command, even if the flag says yes", () => {
    const [a] = parseApprovalList({ pending: [{ ...row, command: "" }] });
    expect(a?.canApprove).toBe(false);
    expect(a?.summary).toBe("send quote");
  });

  it("skips rows without an id and rejects a malformed envelope", () => {
    expect(parseApprovalList({ pending: [{ commandSummary: "x" }, null, row] })).toHaveLength(1);
    expect(() => parseApprovalList({ items: [] })).toThrow(WireError);
    expect(() => parseApprovalList(null)).toThrow(WireError);
  });

  it("treats only resolved: true as a confirmed decision", () => {
    expect(isResolved({ resolved: true, decision: "deny" })).toBe(true);
    expect(isResolved({ resolved: "true" })).toBe(false);
    expect(isResolved(undefined)).toBe(false);
  });
});

describe("dates", () => {
  it("accepts epoch ms and ISO, rejects junk", () => {
    expect(toDate(1000)?.getTime()).toBe(1000);
    expect(toDate("2026-12-02T03:00:00Z")?.toISOString()).toBe("2026-12-02T03:00:00.000Z");
    expect(toDate("not a date")).toBeNull();
    expect(toDate(0)).toBeNull();
    expect(toDate({})).toBeNull();
  });
});

describe("task parsing", () => {
  it("maps native display state, falling back to raw status", () => {
    expect(parseNativeTask({ task_id: "n", display_state: "needs_human" })?.state).toBe("needs_human");
    // The contract's display state wins over the raw status when both are sent.
    expect(parseNativeTask({ task_id: "n", display_state: "needs_human", status: "running" })?.state).toBe("needs_human");
    expect(parseNativeTask({ task_id: "n", status: "cancelled" })?.state).toBe("stopped");
    expect(parseNativeTask({ task_id: "n", display_state: "weird", status: "weird" })?.state).toBe("unknown");
  });

  it("clamps progress and reads the nested trace id", () => {
    const t = parseNativeTask({ task_id: "n", progress_percent: 140, trace: { trace_id: "tr" } });
    expect(t?.progress).toBe(100);
    expect(t?.traceId).toBe("tr");
  });

  it("keeps team tasks with unknown statuses", () => {
    expect(parseTeamTask({ id: "t", status: "archived" })?.status).toBe("unknown");
    expect(parseTeamTaskList({ tasks: [{ id: "t", status: "in_review", identifier: "T-1" }] })[0]?.ref).toBe("T-1");
  });

  it("rejects a list without tasks", () => {
    expect(() => parseNativeTaskList({})).toThrow(WireError);
  });
});

describe("board", () => {
  it("maps every known status to a column", () => {
    for (const s of NATIVE_STATES) {
      const t = parseNativeTask({ task_id: s, display_state: s })!;
      expect(boardSize(buildBoard({ approvals: [], native: [t], team: [] }))).toBe(1);
    }
    for (const s of TEAM_STATUSES) {
      const t = parseTeamTask({ id: s, status: s })!;
      expect(boardSize(buildBoard({ approvals: [], native: [], team: [t] }))).toBe(1);
    }
    for (const v of Object.values(STATUS_VIEW)) expect(COLUMNS).toContain(v.column);
  });

  it("groups by who the work waits on", () => {
    const approvals = parseApprovalList({ pending: [{ id: "a", commandSummary: "x", createdAt: 1 }] });
    const native = parseNativeTaskList({ tasks: [{ task_id: "r", display_state: "running", progress_percent: 40 }] });
    const team = parseTeamTaskList({
      tasks: [
        { id: "b", status: "blocked", assignee_user_id: "me" },
        { id: "v", status: "in_review", assignee_user_id: "other" },
        { id: "d", status: "completed" },
      ],
    });
    const board = buildBoard({ approvals, native, team });
    expect(board.waiting.map((c) => c.id).sort()).toEqual(["a", "b"]);
    expect(board.running[0]?.progress).toBe(40);
    expect(board.review[0]?.id).toBe("v");
    expect(board.done[0]?.id).toBe("d");
  });

  it("splits the caller's tasks into inbox tabs", () => {
    const tasks = NATIVE_STATES.map((s) => parseNativeTask({ task_id: s, display_state: s })!);
    const { needsMe, waiting, done } = splitInboxTasks(tasks);
    expect(needsMe.map((t) => t.id)).toEqual(["needs_human", "outcome_unknown"]);
    expect(waiting.map((t) => t.id)).toEqual(["running"]);
    expect(done.map((t) => t.id)).toEqual(["completed", "failed", "stopped", "unknown"]);
  });

  it("limits team tasks to the user's in Mine scope", () => {
    const team = parseTeamTaskList({
      tasks: [
        { id: "x", status: "blocked", assignee_user_id: "me" },
        { id: "y", status: "blocked" },
      ],
    });
    expect(buildBoard({ approvals: [], native: [], team, mineUserId: "me" }).waiting.map((c) => c.id)).toEqual(["x"]);
  });
});

describe("run timeline", () => {
  const items = parseTimeline({
    items: [
      { id: "1", seq: 1, item_type: "run.status", status: "running" },
      { id: "3", seq: 3, item_type: "tool.result", tool_call_id: "c1", status: "completed", preview: "ok" },
      { id: "2", seq: 2, item_type: "tool.call", tool_name: "stock.read", tool_call_id: "c1" },
      { id: "4", seq: 4, item_type: "tool.call", title: "Price list", tool_call_id: "c2" },
      { id: "5", seq: 5, item_type: "activity", title: "Needs input", status: "waiting", content: "never read" },
    ],
  });

  it("pairs tool calls with results and orders by seq", () => {
    const view = buildRunView(items);
    expect(view.run).toBe("running");
    expect(view.steps.map((s) => [s.title, s.state])).toEqual([
      ["stock.read", "done"],
      ["Price list", "current"],
      ["Needs input", "current"],
    ]);
    expect(view.steps[0]?.detail).toBe("ok");
  });

  it("closes open steps when the run ends", () => {
    const cancelled = parseTimeline({ items: [{ id: "9", seq: 9, item_type: "run.status", status: "cancelled" }] });
    expect(buildRunView([...items, ...cancelled]).steps.filter((s) => s.state === "current")).toHaveLength(0);
    expect(buildRunView([...items, ...cancelled]).steps[1]?.state).toBe("stopped");
  });

  it("marks failed tool results", () => {
    const failed = parseTimeline({ items: [{ id: "6", seq: 6, item_type: "tool.result", tool_call_id: "c2", status: "failed" }] });
    expect(buildRunView([...items, ...failed]).steps[1]?.state).toBe("failed");
  });
});

describe("formatWhen", () => {
  it("shows a time for today and a date otherwise", () => {
    const now = new Date(2026, 11, 2, 15, 0);
    expect(formatWhen(new Date(2026, 11, 2, 9, 5), "en", now)).toBe("09:05");
    expect(formatWhen(new Date(2026, 11, 1, 9, 5), "en", now)).not.toContain("09:05");
  });
});

describe("side-effect outcomes", () => {
  it("classifies server answers without ever assuming success", () => {
    expect(classifyError({ code: "NOT_FOUND" }).kind).toBe("stale");
    expect(classifyError({ code: "UNAUTHORIZED" })).toEqual({ kind: "refused", code: "UNAUTHORIZED" });
    expect(classifyError({ code: "INVALID_REQUEST" }).kind).toBe("refused");
    expect(classifyError({ code: "FAILED_PRECONDITION" }).kind).toBe("prior-unknown");
    // Held by the app while the workspace is confirmed: never sent, so not "unknown".
    expect(classifyError({ code: "WORKSPACE_UNCONFIRMED", retryable: true }).kind).toBe("paused");
    expect(classifyError({ code: "UNAVAILABLE" }).kind).toBe("unknown");
    expect(classifyError({ code: "INTERNAL" }).kind).toBe("unknown");
    expect(classifyError(new Error("socket closed")).kind).toBe("unknown");
    expect(classifyError(undefined).kind).toBe("unknown");
  });

  it("marks a retryable 'unavailable' reply as not applied, still to be re-checked", () => {
    expect(classifyError(new RpcError({ code: "UNAVAILABLE", message: "busy", retryable: true }))).toEqual({
      kind: "unknown",
      notApplied: true,
    });
    expect(classifyError(new RpcError({ code: "UNAVAILABLE", message: "busy" }))).toEqual({ kind: "unknown" });
  });

  it("confirms a stop only when the server reports the task stopped", () => {
    const task = { task_id: "t1", subject: "x" };
    expect(stopOutcome({ ...task, status: "cancelled" })).toEqual({ kind: "confirmed" });
    expect(stopOutcome({ ...task, display_state: "stopped" })).toEqual({ kind: "confirmed" });
    expect(stopOutcome({ ...task, status: "completed" })).toEqual({ kind: "finished", state: "completed" });
    expect(stopOutcome({ ...task, status: "failed" })).toEqual({ kind: "finished", state: "failed" });
    expect(stopOutcome({ ...task, display_state: "outcome_unknown" })).toEqual({ kind: "unknown" });
    expect(stopOutcome({ ...task, status: "running" })).toEqual({ kind: "unknown" });
    expect(stopOutcome({})).toEqual({ kind: "unknown" });
  });
});

describe("load errors", () => {
  it("offers retry only when it can help", () => {
    expect(loadErrorKind(new RpcError({ code: "UNAUTHORIZED", message: "no" }))).toBe("no-access");
    expect(loadErrorKind(new WireError("tasks"))).toBe("unreadable");
    expect(loadErrorKind(new RpcError({ code: "INVALID_REQUEST", message: "bad" }))).toBe("rejected");
    expect(loadErrorKind(new RpcError({ code: "UNAVAILABLE", message: "down" }))).toBe("retry");
    expect(loadErrorKind(new RpcError({ code: "CUSTOM", message: "x", retryable: true }))).toBe("retry");
    expect(loadErrorKind(new Error("socket closed"))).toBe("retry");
  });
});

describe("teams", () => {
  it("never uses the id as a team name", () => {
    expect(parseTeamList({ teams: [{ id: "uuid-1" }, { id: "uuid-2", name: "Ops" }] })).toEqual([
      { id: "uuid-1", name: "" },
      { id: "uuid-2", name: "Ops" },
    ]);
  });
});
