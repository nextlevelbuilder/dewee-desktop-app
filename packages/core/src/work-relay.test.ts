import { describe, expect, it } from "vitest";
import { ClientError, RpcError } from "./transport";
import {
  approvalDecisionOf,
  approvalIdOf,
  mapApprovalDecision,
  mapApprovalList,
  mapNativeTaskList,
  mapNativeTaskOne,
  mapRunTimeline,
  mapWorkTeamTasks,
  readApprovalsAs,
  runTimelineOf,
  WORK_LIST_LIMIT,
  workTaskIdOf,
} from "./work-relay";
import { APPROVALS_QUERY, approvalDecisionBody, isApprovalId, isRunId, TASKS_QUERY, workQuery } from "./work-routes";

const KEY = "0b7f3c1e-2a4d-4c8e-9f10-1234567890ab";
const TASK = "5d0c2a9e-7b1f-4e3a-8c6d-0f9e8d7c6b5a";

/** An approval as the relay answers it (snake_case, epoch seconds). */
const wireApproval = (over: Record<string, unknown> = {}) => ({
  id: "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa",
  external_id: "exec-7f1c0f4e-1111-4c2b-9d3e-bbbbbbbbbbbb",
  approval_type: "exec",
  agent_id: "builder",
  command_summary: "Deploy the site",
  command: "deploy --prod",
  command_hash: "sha256:abc",
  risk_class: "high",
  status: "pending",
  display_state: "needs_human",
  requester_user_id: "usr-1",
  resolver_user_id: "",
  created_at: 1_765_000_000,
  expires_at: 1_765_003_600,
  resolved_at: 0,
  expired: false,
  actionable: true,
  approve_allowed: true,
  ...over,
});

describe("work route rules", () => {
  it("takes approval ids as the upstream does, never a dot-only segment", () => {
    for (const id of ["exec-abc", "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa", "a.b:c_d"]) expect(isApprovalId(id), id).toBe(true);
    for (const id of ["", ".", "..", "a/b", "a b", "x".repeat(101), 5]) expect(isApprovalId(id), String(id)).toBe(false);
    expect(isRunId("run-1")).toBe(true);
    for (const id of ["..", "a/b", "a%2Fb", "a?b"]) expect(isRunId(id), id).toBe(false);
  });

  it("rebuilds only known, single, well-formed query keys", () => {
    expect(
      workQuery(
        [
          ["scope", "workspace"],
          ["status", "pending"],
        ],
        APPROVALS_QUERY,
      ),
    ).toBe("?scope=workspace&status=pending");
    expect(workQuery([], APPROVALS_QUERY)).toBe("");
    expect(workQuery([["scope", "all"]], APPROVALS_QUERY)).toBeNull();
    expect(
      workQuery(
        [
          ["scope", "mine"],
          ["scope", "mine"],
        ],
        APPROVALS_QUERY,
      ),
    ).toBeNull();
    expect(workQuery([["limit", "101"]], APPROVALS_QUERY)).toBeNull();
    expect(workQuery([["mine", "false"]], TASKS_QUERY)).toBeNull();
    expect(workQuery([["__proto__", "x"]], TASKS_QUERY)).toBeNull();
  });

  it("forwards a decision body only in the upstream's shape", () => {
    expect(approvalDecisionBody("approve", { command_hash: "h" })).toEqual({ command_hash: "h" });
    expect(approvalDecisionBody("deny", { command_hash: "h", reason: "  no  " })).toEqual({ command_hash: "h", reason: "no" });
    expect(approvalDecisionBody("deny", { command_hash: "h", reason: "   " })).toBeNull();
    expect(approvalDecisionBody("approve", { command_hash: "h", confirm_unknown_outcome: true })).toBeNull();
    expect(approvalDecisionBody("approve", { command_hash: "" })).toBeNull();
    expect(approvalDecisionBody("approve", { command_hash: "h".repeat(257) })).toBeNull();
    expect(approvalDecisionBody("deny", { command_hash: "h", reason: "x".repeat(1001) })).toBeNull();
    expect(approvalDecisionBody("deny", { command_hash: "h", reason: "bad\u0000" })).toBeNull();
    expect(approvalDecisionBody("deny", { command_hash: "h", reason: "a\ud800" })).toBeNull();
  });
});

describe("work params", () => {
  it("refuses a request without a valid id or key before anything is sent", () => {
    expect(() => approvalIdOf({ id: ".." })).toThrow(ClientError);
    expect(() => workTaskIdOf({ taskId: "abc" })).toThrow(ClientError);
    expect(() => runTimelineOf({ runId: "../x" })).toThrow(ClientError);
    expect(runTimelineOf({ runId: "r1", limit: 900 })).toEqual({ runId: "r1", limit: 499 });
    expect(() => approvalDecisionOf("approve", { id: "a", commandHash: "h" })).toThrow(ClientError);
    expect(() => approvalDecisionOf("deny", { id: "a", commandHash: "h", idempotencyKey: KEY })).toThrow(ClientError);
    expect(approvalDecisionOf("approve", { id: "a", commandHash: "h", idempotencyKey: KEY })).toEqual({
      approvalId: "a",
      body: { command_hash: "h" },
      idempotencyKey: KEY,
    });
  });
});

describe("work answers", () => {
  it("maps approvals to the Gateway list shape, times in milliseconds, named by the card's id", () => {
    const { pending } = mapApprovalList({ approvals: [wireApproval(), { id: ".." }, null], total: 3 }, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: "exec-7f1c0f4e-1111-4c2b-9d3e-bbbbbbbbbbbb",
      commandSummary: "Deploy the site",
      commandHash: "sha256:abc",
      createdAt: 1_765_000_000_000,
      expiresAt: 1_765_003_600_000,
      status: "pending",
      actionable: true,
      canDecide: true,
    });
    expect(mapApprovalList({ approvals: [wireApproval({ external_id: "" })] }, false).pending[0]).toMatchObject({
      id: "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa",
      canDecide: false,
    });
  });

  it("says when a list holds more than the page it carries", () => {
    // The server's approvals `total` is the page's own length, so only a full page says more may exist.
    const approvals = (n: number) => ({ approvals: Array.from({ length: n }, () => wireApproval()), total: n });
    expect(mapApprovalList(approvals(WORK_LIST_LIMIT - 1), true).more).toBe(false);
    expect(mapApprovalList(approvals(WORK_LIST_LIMIT), true).more).toBe(true);
    expect(mapApprovalList(approvals(WORK_LIST_LIMIT), false).more).toBe(true);
    // A full page counts as sent, even when an item in it can't be read.
    const withUnreadable = approvals(WORK_LIST_LIMIT);
    withUnreadable.approvals[0] = { id: ".." } as never;
    const mapped = mapApprovalList(withUnreadable, true);
    expect(mapped.pending).toHaveLength(WORK_LIST_LIMIT - 1);
    expect(mapped.more).toBe(true);
    expect(mapApprovalList({ approvals: [] }, true).more).toBe(false);
    expect(mapNativeTaskList({ tasks: [], has_more: true }).more).toBe(true);
    expect(mapNativeTaskList({ tasks: [] }).more).toBe(false);
    const team = (n: number) => ({ tasks: Array.from({ length: n }, () => ({ id: TASK, subject: "x", status: "in_progress" })) });
    // Team tasks carry no count: a full page may have more beyond it.
    expect(mapWorkTeamTasks(team(WORK_LIST_LIMIT - 1), KEY).more).toBe(false);
    expect(mapWorkTeamTasks(team(WORK_LIST_LIMIT), KEY).more).toBe(true);
  });

  it("confirms a decision only when the approval now carries it", () => {
    expect(mapApprovalDecision("approve", { approval: wireApproval({ status: "approved" }) }).resolved).toBe(true);
    expect(mapApprovalDecision("deny", { approval: wireApproval({ status: "approved" }) }).resolved).toBe(false);
    expect(mapApprovalDecision("deny", {})).toEqual({ resolved: false });
  });

  it("maps the person's tasks, team tasks and run steps to the shapes the screens read", () => {
    const task = {
      id: TASK,
      subject: "Weekly report",
      status: "running",
      display_state: "running",
      agent_key: "writer",
      progress_percent: 40,
    };
    expect(mapNativeTaskList({ tasks: [task, { id: "nope" }], has_more: false }).tasks).toEqual([
      expect.objectContaining({ task_id: TASK, parent_agent_key: "writer", progress_percent: 40 }),
    ]);
    expect(mapNativeTaskOne({ task })).toMatchObject({ task_id: TASK });
    expect(mapNativeTaskOne({})).toEqual({});
    expect(mapWorkTeamTasks({ tasks: [{ id: TASK, identifier: "T-1", subject: "x", status: "in_progress" }] }, KEY).tasks[0]).toMatchObject(
      {
        id: TASK,
        team_id: KEY,
      },
    );
    expect(mapRunTimeline({ items: [{ id: "i1", seq: 1, type: "tool_call", tool_name: "search", created_at: "t" }, { seq: 2 }] })).toEqual({
      items: [{ id: "i1", seq: 1, item_type: "tool_call", tool_name: "search", created_at: "t" }],
      more: false,
    });
    expect(mapRunTimeline({ items: [], has_more: true }).more).toBe(true);
    expect(mapRunTimeline({ items: [], has_more: "yes" }).more).toBe(false);
  });

  it("reads the workspace's approvals for a decider and falls back to the person's own otherwise", async () => {
    const scopes: string[] = [];
    const decider = await readApprovalsAs(async (scope) => {
      scopes.push(scope);
      return { approvals: [wireApproval()] };
    }, mapApprovalList);
    expect(decider.pending[0]?.canDecide).toBe(true);
    expect(scopes).toEqual(["workspace"]);

    const forbidden = new RpcError({ code: "PERMISSION_DENIED", message: "", details: { relayCode: "workspace_approvals_forbidden" } });
    const member = await readApprovalsAs(async (scope) => {
      if (scope === "workspace") throw forbidden;
      return { approvals: [wireApproval()] };
    }, mapApprovalList);
    expect(member.pending[0]?.canDecide).toBe(false);

    // Any other refusal is the caller's: no silent fallback to a narrower read.
    const off = new RpcError({ code: "NOT_FOUND", message: "", details: { relay_code: "client_unavailable", status: 404 } });
    await expect(
      readApprovalsAs(async () => {
        throw off;
      }, mapApprovalList),
    ).rejects.toBe(off);
  });
});
