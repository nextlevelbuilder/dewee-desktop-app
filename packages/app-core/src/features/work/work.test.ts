import { APPROVAL_CONFLICT_REASONS, type ConnectionState, type ErrorKind, RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { readFailure, UnreadableReplyError } from "../../shared/read-failure";
import { boardSize, buildBoard, COLUMNS, STATUS_VIEW, splitInboxTasks } from "./board";
import { formatWhen } from "./format";
import { stopOutcome } from "./hooks";
import { type SideEffectOutcome, sideEffectOutcome } from "./outcome";
import { isActionableNow, isResolved, NATIVE_STATES, parseApprovalList, parseNativeTask, parseNativeTaskList } from "./parse";
import { parseTeamList, parseTeamTask, parseTeamTaskList, parseTimeline, TEAM_STATUSES } from "./parse-team";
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

  it("keeps why the workflow withholds approve only for a known code while approve is not allowed", () => {
    const parse = (over: Record<string, unknown>) => parseApprovalList({ pending: [{ ...row, ...over }] })[0]!;
    for (const reason of ["requester_cannot_decide", "draft_changed", "optimizer_draft", "invalid_scope"]) {
      expect(parse({ approveAllowed: false, approveBlockedReason: reason })).toMatchObject({
        canApprove: false,
        approveBlockedReason: reason,
      });
    }
    // A newer server's code, server text, or a reason sent with approve allowed: no reason is kept.
    expect(parse({ approveAllowed: false, approveBlockedReason: "some_new_code" }).approveBlockedReason).toBeUndefined();
    expect(parse({ approveAllowed: false, approveBlockedReason: "You asked for it." }).approveBlockedReason).toBeUndefined();
    expect(parse({ approveAllowed: true, approveBlockedReason: "requester_cannot_decide" })).toMatchObject({ canApprove: true });
    expect(parse({ approveAllowed: true, approveBlockedReason: "requester_cannot_decide" }).approveBlockedReason).toBeUndefined();
    expect(parse({ approveAllowed: false }).approveBlockedReason).toBeUndefined();
  });

  it("skips rows without an id and rejects a malformed envelope", () => {
    expect(parseApprovalList({ pending: [{ commandSummary: "x" }, null, row] })).toHaveLength(1);
    expect(() => parseApprovalList({ items: [] })).toThrow(WireError);
    expect(() => parseApprovalList(null)).toThrow(WireError);
  });

  it("can be decided only while not expired, not past its time and not refused by the server", () => {
    const before = 1_700_000_000_000;
    const parse = (over: Record<string, unknown>) => parseApprovalList({ pending: [{ ...row, ...over }] })[0]!;
    expect(isActionableNow(parse({}), before)).toBe(true);
    expect(parse({}).actionable).toBe(true);
    expect(isActionableNow(parse({ actionable: true }), before)).toBe(true);
    expect(isActionableNow(parse({ actionable: false }), before)).toBe(false);
    expect(isActionableNow(parse({ expired: true }), before)).toBe(false);
    expect(isActionableNow(parse({ status: "expired" }), before)).toBe(false);
    expect(isActionableNow(parse({}), 1_700_000_600_000)).toBe(false);
    expect(isActionableNow(parse({ expiresAt: undefined }), before)).toBe(true);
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

  it("leaves open steps unknown, not in progress, when the run's end lies past the steps read", () => {
    const view = buildRunView(items, true);
    expect(view.run).toBe("unknown");
    expect(view.steps.map((s) => s.state)).toEqual(["done", "unknown", "unknown"]);
    // An end on the page still closes them, whatever lies past it.
    const completed = parseTimeline({ items: [{ id: "9", seq: 9, item_type: "run.status", status: "completed" }] });
    expect(buildRunView([...items, ...completed], true).steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
  });

  it("pairs a result without a call id with the earliest waiting call of the same tool", () => {
    const relayed = parseTimeline({
      items: [
        { id: "a", seq: 1, item_type: "tool.call", tool_name: "fetch", created_at: "2026-12-15T01:00:00Z" },
        { id: "b", seq: 2, item_type: "tool.call", tool_name: "fetch" },
        { id: "c", seq: 3, item_type: "tool.result", tool_name: "fetch", status: "completed", created_at: "2026-12-15T01:00:04Z" },
        { id: "d", seq: 4, item_type: "tool.result", tool_name: "other", status: "completed" },
      ],
    });
    const view = buildRunView(relayed);
    expect(view.steps.map((s) => [s.key, s.state])).toEqual([
      ["a", "done"],
      ["b", "current"],
      ["d", "done"],
    ]);
    expect(view.steps[0]?.toolName).toBe("fetch");
    expect(view.steps[0]?.at?.toISOString()).toBe("2026-12-15T01:00:00.000Z");
    expect(view.steps[0]?.endedAt?.toISOString()).toBe("2026-12-15T01:00:04.000Z");
  });

  it("pairs by name only with calls that have no id, and folds a repeated call id into its call", () => {
    const mixed = parseTimeline({
      items: [
        { id: "a", seq: 1, item_type: "tool.call", tool_name: "fetch", tool_call_id: "c1" },
        { id: "b", seq: 2, item_type: "tool.result", tool_name: "fetch", status: "completed" },
        { id: "c", seq: 3, item_type: "tool.result", tool_call_id: "c1", status: "completed" },
        { id: "d", seq: 4, item_type: "tool.result", tool_call_id: "c1", status: "failed" },
      ],
    });
    expect(buildRunView(mixed).steps.map((s) => [s.key, s.state])).toEqual([
      ["a", "failed"],
      ["b", "done"],
    ]);
  });

  it("marks a step closed only by the run's end", () => {
    const ended = parseTimeline({ items: [{ id: "9", seq: 9, item_type: "run.status", status: "completed" }] });
    const view = buildRunView([...items, ...ended]);
    expect(view.steps.map((s) => !!s.closedByRun)).toEqual([false, true, true]);
    expect(view.steps[1]?.endedAt).toBeUndefined();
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
  const rpc = (code: string, retryable?: boolean) => new RpcError({ code, message: code, retryable });
  const outcome = (err: unknown, connection: ConnectionState = "connected") => sideEffectOutcome(err, connection);

  it("classifies server answers without ever assuming success", () => {
    expect(outcome({ code: "NOT_FOUND" }).kind).toBe("stale");
    expect(outcome({ code: "UNAUTHORIZED" })).toEqual({ kind: "refused", reason: "access" });
    expect(outcome({ code: "PERMISSION_DENIED" })).toEqual({ kind: "refused", reason: "access" });
    expect(outcome({ code: "POLICY_DENIED" })).toEqual({ kind: "refused", reason: "access" });
    expect(outcome({ code: "TENANT_ACCESS_REVOKED" })).toEqual({ kind: "refused", reason: "membership" });
    expect(outcome({ code: "INVALID_REQUEST" })).toEqual({ kind: "refused", reason: "invalid" });
    expect(outcome({ code: "NOT_IMPLEMENTED" })).toEqual({ kind: "refused", reason: "unsupported" });
    expect(outcome({ code: "FAILED_PRECONDITION" }).kind).toBe("prior-unknown");
    // Held by the app while the workspace is confirmed: never sent, so not "unknown".
    expect(outcome({ code: "WORKSPACE_UNCONFIRMED", retryable: true }).kind).toBe("paused");
    expect(outcome({ code: "UNAVAILABLE" })).toEqual({ kind: "unknown" });
    expect(outcome(new Error("socket closed"))).toEqual({ kind: "unknown" });
    expect(outcome(undefined)).toEqual({ kind: "unknown" });
  });

  it("reports an INTERNAL as an unknown outcome to reconcile, never as retryable or not applied, even unflagged", () => {
    expect(outcome(rpc("INTERNAL"))).toEqual({ kind: "unknown" });
    expect(outcome({ code: "INTERNAL" })).toEqual({ kind: "unknown" });
    // The read rule would make an unflagged INTERNAL retryable; a side effect never takes it.
    expect(outcome(rpc("INTERNAL", false))).toEqual({ kind: "unknown" });
  });

  it("explains an expired session as signed out, including an ambiguous refusal on a signed-out transport", () => {
    expect(outcome(rpc("UNAUTHENTICATED"))).toEqual({ kind: "signed-out" });
    expect(outcome(rpc("IDENTITY_REQUIRED", true))).toEqual({ kind: "signed-out" });
    expect(outcome(rpc("UNAUTHORIZED"), "signed-out")).toEqual({ kind: "signed-out" });
    expect(outcome(rpc("TENANT_ACCESS_REVOKED"), "signed-out")).toEqual({ kind: "signed-out" });
    // On a live connection the same codes are refusals.
    expect(outcome(rpc("UNAUTHORIZED"), "connected")).toEqual({ kind: "refused", reason: "access" });
  });

  it("marks only a reply the server flagged retryable as not applied, still to be re-checked", () => {
    expect(outcome(rpc("UNAVAILABLE", true))).toEqual({ kind: "unknown", notApplied: true });
    expect(outcome(rpc("RATE_LIMITED", true))).toEqual({ kind: "unknown", notApplied: true });
    // The kind's own default says retryable, but only the server's flag says nothing was applied.
    expect(outcome(rpc("UNAVAILABLE"))).toEqual({ kind: "unknown" });
    expect(outcome(rpc("RESOURCE_EXHAUSTED"))).toEqual({ kind: "unknown" });
    expect(outcome(rpc("RATE_LIMITED"))).toEqual({ kind: "unknown" });
  });

  it("keeps an answer that cannot say the change did not run as an unknown outcome, never refused, stale or not applied", () => {
    // The key was already used, so an earlier attempt with it ran: not a plain refusal.
    expect(outcome(rpc("IDEMPOTENCY_KEY_REUSED"))).toEqual({ kind: "unknown" });
    expect(outcome(rpc("IDEMPOTENCY_KEY_REUSED", false))).toEqual({ kind: "unknown" });
    // An agent may time out after doing part of the work, whatever the server's flag says.
    expect(outcome(rpc("AGENT_TIMEOUT", true))).toEqual({ kind: "unknown" });
    expect(outcome(rpc("AGENT_TIMEOUT"))).toEqual({ kind: "unknown" });
    // A workspace that did not resolve is not "this item is gone".
    expect(outcome(rpc("TENANT_NOT_FOUND"))).toEqual({ kind: "unknown" });
    // A remediation asking to sign in again does not turn one of them into "not taken".
    const reauth = new RpcError({ code: "AGENT_TIMEOUT", message: "x", details: { remediation: { action: "reauthenticate" } } });
    expect(outcome(reauth)).toEqual({ kind: "unknown" });
    // The other invalid codes are still refusals: nothing ran.
    expect(outcome(rpc("IDEMPOTENCY_KEY_INVALID"))).toEqual({ kind: "refused", reason: "invalid" });
  });

  it("lets a reauthenticate remediation mean an expired session only on an identity refusal", () => {
    const reauth = (code: string, retryable?: boolean) =>
      new RpcError({ code, message: code, retryable, details: { remediation: { action: "reauthenticate" } } });
    // Identity refusals: nothing was taken either way, and the next action is signing in.
    expect(outcome(reauth("UNAUTHORIZED"))).toEqual({ kind: "signed-out" });
    expect(outcome(reauth("PERMISSION_DENIED"))).toEqual({ kind: "signed-out" });
    expect(outcome(reauth("TENANT_ACCESS_REVOKED"))).toEqual({ kind: "signed-out" });
    expect(outcome(reauth("IDENTITY_REQUIRED"))).toEqual({ kind: "signed-out" });
    // Every other code keeps the outcome it has without the remediation, never "not taken".
    for (const [code, retryable] of [
      ["INTERNAL", undefined],
      ["INTERNAL", true],
      ["FAILED_PRECONDITION", undefined],
      ["IDEMPOTENCY_IN_PROGRESS", true],
      ["ACCOUNT_CHANGED", false],
      ["UNAVAILABLE", true],
      ["REQUEST_TOO_LARGE", undefined],
      ["NOT_FOUND", undefined],
    ] as const) {
      expect(outcome(reauth(code, retryable)), code).toEqual(outcome(rpc(code, retryable)));
      expect(outcome(reauth(code, retryable)).kind, code).not.toBe("signed-out");
    }
    expect(outcome(reauth("INTERNAL"))).toEqual({ kind: "unknown" });
    expect(outcome(reauth("FAILED_PRECONDITION"))).toEqual({ kind: "prior-unknown" });
    expect(outcome(reauth("IDEMPOTENCY_IN_PROGRESS", true))).toEqual({ kind: "unknown" });
    expect(outcome(reauth("ACCOUNT_CHANGED"))).toEqual({ kind: "unknown" });
    // A plain object with the same shape reads the same way.
    expect(outcome({ code: "INTERNAL", details: { remediation: { action: "reauthenticate" } } })).toEqual({ kind: "unknown" });
  });

  it("explains every shared error kind, and nothing unlisted as refused or stale", () => {
    const byKind: Record<ErrorKind, string> = {
      "signed-out": "UNAUTHENTICATED",
      denied: "PERMISSION_DENIED",
      "not-member": "TENANT_ACCESS_REVOKED",
      "not-found": "NOT_FOUND",
      unsupported: "METHOD_NOT_FOUND",
      invalid: "REQUEST_TOO_LARGE",
      "rate-limited": "RATE_LIMITED",
      unavailable: "SOURCE_UNAVAILABLE",
      unknown: "VERSION_CONFLICT",
    };
    const expected: Record<ErrorKind, SideEffectOutcome> = {
      "signed-out": { kind: "signed-out" },
      denied: { kind: "refused", reason: "access" },
      "not-member": { kind: "refused", reason: "membership" },
      "not-found": { kind: "stale" },
      unsupported: { kind: "refused", reason: "unsupported" },
      invalid: { kind: "refused", reason: "invalid" },
      "rate-limited": { kind: "unknown" },
      unavailable: { kind: "unknown" },
      unknown: { kind: "unknown" },
    };
    for (const kind of Object.keys(byKind) as ErrorKind[]) {
      expect(outcome(rpc(byKind[kind])), kind).toEqual(expected[kind]);
    }
    for (const code of ["SOMETHING_NEW", "ALREADY_EXISTS", "IDEMPOTENCY_IN_PROGRESS", "CHALLENGE_REQUIRED"]) {
      expect(outcome(rpc(code, true)).kind, code).toBe("unknown");
    }
  });

  it("maps every decision conflict reason a host passes on, and treats any other as a refusal, never stale", () => {
    const conflict = (reason?: string, relayCode = "approval_conflict") =>
      outcome(new RpcError({ code: "FAILED_PRECONDITION", message: "", details: reason ? { relayCode, reason } : { relayCode } }));
    const expected: Record<string, SideEffectOutcome> = {
      already_decided: { kind: "stale", reason: "decided" },
      command_changed: { kind: "stale", reason: "changed" },
      approve_not_allowed: { kind: "refused", reason: "invalid" },
      idempotency_key_reused: { kind: "unknown" },
      confirmation_not_applicable: { kind: "refused", reason: "invalid" },
      approval_prior_outcome_unknown: { kind: "prior-unknown" },
      not_accepted: { kind: "refused", reason: "not-accepted" },
      expired: { kind: "stale", reason: "expired" },
      approval_run_not_waiting: { kind: "stale", reason: "withdrawn" },
      requester_cannot_decide: { kind: "refused", reason: "not-accepted", workflowReason: "requester_cannot_decide" },
      draft_changed: { kind: "refused", reason: "not-accepted", workflowReason: "draft_changed" },
      optimizer_draft: { kind: "refused", reason: "not-accepted", workflowReason: "optimizer_draft" },
      invalid_scope: { kind: "refused", reason: "not-accepted", workflowReason: "invalid_scope" },
    };
    // A code added to the hosts' list must get its own mapping here, not fall to the generic refusal.
    expect(new Set(Object.keys(expected))).toEqual(APPROVAL_CONFLICT_REASONS);
    for (const [reason, want] of Object.entries(expected)) expect(conflict(reason), reason).toEqual(want);
    // An older server sends no reason; a host drops a newer code it does not know.
    expect(conflict()).toEqual({ kind: "refused", reason: "not-accepted" });
    expect(conflict("publish_requester_cannot_decide")).toEqual({ kind: "refused", reason: "not-accepted" });
    expect(conflict("draft_withdrawn_by_policy")).toEqual({ kind: "refused", reason: "not-accepted" });
    expect(conflict(undefined, "approval_expired")).toEqual({ kind: "stale", reason: "expired" });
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
  const read = (err: unknown) => readFailure(err, "connected");

  it("explains a work reply this client cannot read as unreadable, with no retry", () => {
    expect(new WireError("tasks")).toBeInstanceOf(UnreadableReplyError);
    expect(read(new WireError("tasks"))).toEqual({ kind: "unreadable", retryable: false });
  });

  it("offers Try again for a read that got INTERNAL, which it never does for a side effect", () => {
    expect(read(new RpcError({ code: "INTERNAL", message: "x" }))).toEqual({ kind: "unknown", retryable: true });
    expect(sideEffectOutcome(new RpcError({ code: "INTERNAL", message: "x" }), "connected")).toEqual({ kind: "unknown" });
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
