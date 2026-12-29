import { describe, expect, it } from "vitest";
import { ClientError, RpcError } from "./transport";
import {
  approvalDecisionOf,
  approvalIdOf,
  approvalStatusOf,
  closedReviewTask,
  DECIDED_APPROVAL_READS,
  interactionConflictCase,
  interactionResolveOf,
  MORE_FACTS_LABEL,
  mapApproval,
  mapApprovalDecision,
  mapApprovalList,
  mapInteractionCase,
  mapInteractionOne,
  mapInteractionPages,
  mapInteractionResolve,
  mapNativeTaskList,
  mapNativeTaskOne,
  mapRunTimeline,
  mapTeamReview,
  mapWorkTeamTasks,
  readApprovalsAs,
  readDecidedApprovals,
  runTimelineOf,
  taskStopOf,
  teamReviewOf,
  WORK_LIST_LIMIT,
  workTaskIdOf,
} from "./work-relay";
import {
  APPROVALS_QUERY,
  APPROVE_BLOCKED_REASONS,
  approvalDecisionBody,
  approvalDecisionInput,
  approvalsQuery,
  DECIDED_APPROVALS_LIMIT,
  interactionReasonsFor,
  interactionResolveBody,
  interactionsQuery,
  isApprovalId,
  isInteractionCaseId,
  isRunId,
  isTaskStopBody,
  TASKS_QUERY,
  teamReviewBody,
  workQuery,
} from "./work-routes";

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

  it("takes a workflow approval's decision without a hash, and forwards neither a hash nor the type", () => {
    // The Gateway serves workflow_node and workflow_publish approvals with no command or hash.
    expect(approvalDecisionBody("approve", { approval_type: "workflow_node" })).toEqual({});
    expect(approvalDecisionBody("deny", { approval_type: "workflow_node", reason: "  wrong data " })).toEqual({ reason: "wrong data" });
    expect(approvalDecisionBody("approve", { approval_type: "workflow_publish", reason: "ok" })).toEqual({ reason: "ok" });
    expect(approvalDecisionInput("deny", { approval_type: "workflow_publish", reason: "no" })).toEqual({
      approval_type: "workflow_publish",
      reason: "no",
    });
    // A served hash is still sent as given; the type is checked and dropped.
    expect(approvalDecisionBody("approve", { approval_type: "workflow_node", command_hash: "h" })).toEqual({ command_hash: "h" });
    // A deny still needs its reason.
    expect(approvalDecisionBody("deny", { approval_type: "workflow_node" })).toBeNull();
  });

  it("still needs the full command's hash for any other approval", () => {
    expect(approvalDecisionBody("approve", {})).toBeNull();
    expect(approvalDecisionBody("approve", { reason: "ok" })).toBeNull();
    expect(approvalDecisionBody("approve", { approval_type: "exec_shell" })).toBeNull();
    expect(approvalDecisionBody("approve", { approval_type: "exec_shell", command_hash: "h" })).toBeNull();
    expect(approvalDecisionBody("approve", { approval_type: "workflow_node", command_hash: "" })).toBeNull();
    expect(approvalDecisionBody("approve", { approval_type: 5 })).toBeNull();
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

  it("decides a workflow approval served without a hash, and an exec_shell one only with its hash", () => {
    const wf = { id: "wfnode:run-1:approve_step:1", commandHash: "", idempotencyKey: KEY };
    expect(approvalDecisionOf("approve", { ...wf, approvalType: "workflow_node" }).body).toEqual({ approval_type: "workflow_node" });
    expect(approvalDecisionOf("deny", { ...wf, approvalType: "workflow_node", reason: "wrong data" }).body).toEqual({
      approval_type: "workflow_node",
      reason: "wrong data",
    });
    expect(approvalDecisionOf("approve", { ...wf, approvalType: "workflow_publish" }).body).toEqual({ approval_type: "workflow_publish" });
    // A workflow approval served with a hash sends it, as any other does.
    expect(approvalDecisionOf("approve", { ...wf, commandHash: "h", approvalType: "workflow_node" }).body).toEqual({ command_hash: "h" });
    // A command's approval without its hash is refused here, before anything is sent.
    expect(() => approvalDecisionOf("approve", { ...wf, approvalType: "exec_shell" })).toThrow(ClientError);
    expect(() => approvalDecisionOf("approve", wf)).toThrow(ClientError);
    expect(() => approvalDecisionOf("deny", { ...wf, approvalType: "workflow_node" })).toThrow(ClientError);
    let refused: unknown;
    try {
      approvalDecisionOf("approve", { ...wf, approvalType: "exec_shell" });
    } catch (error) {
      refused = error;
    }
    expect((refused as ClientError).clientReason).toBe("incomplete-request");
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

  it("keeps the server's expiry and not-actionable answer, and reads a missing actionable as not refused", () => {
    const [expired] = mapApprovalList({ approvals: [wireApproval({ status: "expired", expired: true, actionable: false })] }, true).pending;
    expect(expired).toMatchObject({ status: "expired", expired: true, actionable: false });
    const { actionable: _omit, ...older } = wireApproval();
    expect(mapApprovalList({ approvals: [older] }, true).pending[0]).toMatchObject({ actionable: true });
  });

  it("keeps the external id as the approval's id and exposes the row id a decision is sent to", () => {
    const row = "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa";
    const [wf] = mapApprovalList(
      { approvals: [wireApproval({ external_id: `wfnode:${TASK}:gate:1`, approval_type: "workflow_node" })] },
      true,
    ).pending;
    expect(wf).toMatchObject({ id: `wfnode:${TASK}:gate:1`, rowId: row });
    const [exec] = mapApprovalList({ approvals: [wireApproval()] }, true).pending;
    expect(exec).toMatchObject({ id: "exec-7f1c0f4e-1111-4c2b-9d3e-bbbbbbbbbbbb", rowId: row });
    const [rowOnly] = mapApprovalList({ approvals: [wireApproval({ external_id: "" })] }, true).pending;
    expect(rowOnly).toMatchObject({ id: row, rowId: row });
  });

  it("keeps a workflow approval's type and string evidence, bounded", () => {
    const wf = wireApproval({
      external_id: "wfnode:run-1:approve_step:1",
      approval_type: "workflow_node",
      agent_id: "",
      command: "",
      command_hash: "",
      evidence: {
        workflow_id: "wf-1",
        version: "1",
        run_id: "run-1",
        node_id: "approve_step",
        attempt_group: "1",
        n: 5,
        long: "x".repeat(2001),
      },
    });
    const [a] = mapApprovalList({ approvals: [wf] }, true).pending;
    expect(a).toMatchObject({ approvalType: "workflow_node", commandHash: "", approveAllowed: true });
    expect(a?.evidence).toEqual({ workflow_id: "wf-1", version: "1", run_id: "run-1", node_id: "approve_step", attempt_group: "1" });
    expect(mapApprovalList({ approvals: [wireApproval({ evidence: ["x"] })] }, true).pending[0]?.evidence).toEqual({});
  });

  it("passes on why the workflow withholds approve only as a known code, and only with approve not allowed", () => {
    const one = (over: Record<string, unknown>) =>
      mapApprovalList({ approvals: [wireApproval({ approval_type: "workflow_publish", ...over })] }, true).pending[0];
    for (const reason of APPROVE_BLOCKED_REASONS) {
      expect(one({ approve_allowed: false, approve_blocked_reason: reason })).toMatchObject({
        approveAllowed: false,
        approveBlockedReason: reason,
      });
    }
    // A code this client does not know, or server text, is dropped; so is a reason beside approve allowed.
    expect(one({ approve_allowed: false, approve_blocked_reason: "new_code" })).not.toHaveProperty("approveBlockedReason");
    expect(one({ approve_allowed: false, approve_blocked_reason: "You asked for it" })).not.toHaveProperty("approveBlockedReason");
    expect(one({ approve_allowed: true, approve_blocked_reason: "requester_cannot_decide" })).not.toHaveProperty("approveBlockedReason");
    expect(one({ approve_allowed: false })).not.toHaveProperty("approveBlockedReason");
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

describe("a requester's decided approvals", () => {
  it("takes one of the four statuses the server filters by, pending when none is given", () => {
    expect(approvalStatusOf(undefined)).toBe("pending");
    for (const status of ["pending", "approved", "denied", "expired"]) expect(approvalStatusOf(status)).toBe(status);
    for (const bad of ["", "all", "Approved", "approved ", null, 1]) {
      expect(() => approvalStatusOf(bad), String(bad)).toThrow(ClientError);
    }
  });

  it("relays a decided status only for the person's own approvals and at most twenty", () => {
    const q = (pairs: [string, string][]) => approvalsQuery(pairs);
    expect(
      q([
        ["scope", "mine"],
        ["status", "approved"],
        ["limit", "20"],
      ]),
    ).toBe("?scope=mine&status=approved&limit=20");
    expect(
      q([
        ["status", "expired"],
        ["scope", "mine"],
        ["limit", "5"],
      ]),
    ).toBe("?status=expired&scope=mine&limit=5");
    // The pending reads keep their shapes, a decider's workspace-wide read included.
    expect(
      q([
        ["scope", "workspace"],
        ["status", "pending"],
        ["limit", "100"],
      ]),
    ).toBe("?scope=workspace&status=pending&limit=100");
    expect(q([])).toBe("");
    for (const refused of [
      [
        ["scope", "workspace"],
        ["status", "denied"],
        ["limit", "20"],
      ],
      [
        ["status", "approved"],
        ["limit", "20"],
      ],
      [
        ["scope", "mine"],
        ["status", "expired"],
      ],
      [
        ["scope", "mine"],
        ["status", "approved"],
        ["limit", "21"],
      ],
      [
        ["scope", "mine"],
        ["status", "approved"],
        ["status", "pending"],
        ["limit", "20"],
      ],
      [
        ["scope", "mine"],
        ["status", "all"],
        ["limit", "20"],
      ],
      // Without a status the upstream serves every status, so a workspace-wide read must name pending.
      [["scope", "workspace"]],
      [
        ["scope", "workspace"],
        ["limit", "20"],
      ],
    ] as [string, string][][]) {
      expect(q(refused), JSON.stringify(refused)).toBeNull();
    }
  });

  it("maps the outcome fields exactly as the server sends them", () => {
    const a = mapApproval(
      wireApproval({
        status: "approved",
        display_state: "failed",
        decision_reason: "ok for today",
        execution_outcome: "failed",
        resolved_at: 1_765_000_100,
      }),
      false,
    );
    expect(a).toMatchObject({
      status: "approved",
      displayState: "failed",
      decisionReason: "ok for today",
      executionOutcome: "failed",
      resolvedAt: 1_765_000_100_000,
      canDecide: false,
    });
  });

  it("reads each decided status and the pending one as the person's own, keeping only what the server serves as decided", async () => {
    const asked: string[] = [];
    const pages: Record<string, unknown> = {
      approved: { approvals: [wireApproval({ id: "a-1", external_id: "", status: "approved", resolved_at: 1_765_000_300 })] },
      denied: {
        approvals: [wireApproval({ id: "d-1", external_id: "", status: "denied", decision_reason: "not now", resolved_at: 1_765_000_500 })],
      },
      // A request stored as expired has no decision time: it is placed by its expiry.
      expired: { approvals: [wireApproval({ id: "e-1", external_id: "", status: "expired", expires_at: 1_765_000_400 })] },
      // The pending read holds a request still waiting, which stays out, and one the server
      // serves as expired before it stored it so, which is kept.
      pending: {
        approvals: [
          wireApproval({ id: "p-1", external_id: "", status: "pending" }),
          wireApproval({ id: "p-2", external_id: "", status: "expired", expired: true, expires_at: 1_765_000_200 }),
        ],
      },
    };
    const { decided } = await readDecidedApprovals(async (status) => {
      asked.push(status);
      return pages[status];
    });
    expect(asked.sort()).toEqual([...DECIDED_APPROVAL_READS].sort());
    expect(decided.map((a) => a.id)).toEqual(["d-1", "e-1", "a-1", "p-2"]);
    expect(decided[0]).toMatchObject({ status: "denied", decisionReason: "not now", canDecide: false });
  });

  it("keeps one entry per approval and at most twenty, newest outcome first", async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      wireApproval({ id: `a-${i}`, external_id: "", status: "approved", resolved_at: 1_765_000_000 + i }),
    );
    const { decided } = await readDecidedApprovals(async (status) => ({ approvals: status === "approved" ? many : [many[24]] }));
    expect(decided).toHaveLength(DECIDED_APPROVALS_LIMIT);
    expect(decided[0]?.id).toBe("a-24");
    expect(new Set(decided.map((a) => a.id)).size).toBe(DECIDED_APPROVALS_LIMIT);
  });

  it("fails as a whole when any read fails, so a partial list never reads as complete", async () => {
    const down = new RpcError({ code: "UNAVAILABLE", message: "down" });
    await expect(
      readDecidedApprovals(async (status) => {
        if (status === "denied") throw down;
        return { approvals: [] };
      }),
    ).rejects.toBe(down);
  });
});

describe("interaction cases", () => {
  const CASE = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
  const OTHER = "7e2b4c6d-8f0a-4b1c-9d2e-3f4a5b6c7d8e";
  const wireCase = (over: Record<string, unknown> = {}) => ({
    id: CASE,
    code: "IC-1",
    kind: "approval",
    state: "pending",
    agent_name: "Billing agent",
    action_kind: "invoice.send",
    action_hash: "ah-1",
    action_summary: "Send the invoice",
    action_facts: [{ label: "Recipient", value: "billing@acme.example" }],
    deadline: "2026-12-17T10:00:00Z",
    can_decide: true,
    created_at: "2026-12-17T09:00:00Z",
    approvers: [{ user_id: "u-2" }],
    requester_user_id: "u-9",
    ...over,
  });

  it("lists only a kind it shows, pending, bounded, with a cursor of the server's shape", () => {
    expect(
      interactionsQuery([
        ["kind", "approval"],
        ["state", "pending"],
        ["limit", "100"],
      ]),
    ).not.toBeNull();
    expect(
      interactionsQuery([
        ["kind", "consultation"],
        ["cursor", "abc_D-9"],
      ]),
    ).not.toBeNull();
    for (const q of [
      [],
      [["state", "pending"]],
      [["kind", "takeover"]],
      [
        ["kind", "approval"],
        ["state", "open"],
      ],
      [
        ["kind", "approval"],
        ["limit", "101"],
      ],
      [
        ["kind", "approval"],
        ["limit", "0"],
      ],
      [
        ["kind", "approval"],
        ["cursor", "a.b"],
      ],
      [
        ["kind", "approval"],
        ["cursor", "a".repeat(17)],
      ],
      [
        ["kind", "approval"],
        ["kind", "approval"],
      ],
      [
        ["kind", "approval"],
        ["approvers", "1"],
      ],
    ] as [string, string][][]) {
      expect(interactionsQuery(q), JSON.stringify(q)).toBeNull();
    }
    expect(isInteractionCaseId(CASE)).toBe(true);
    expect(isInteractionCaseId("../x")).toBe(false);
  });

  it("rebuilds a decision body from known fields only, an answer for respond only", () => {
    expect(interactionResolveBody({ decision: "approve", expected_action_hash: "ah-1" })).toEqual({
      decision: "approve",
      expected_action_hash: "ah-1",
    });
    expect(interactionResolveBody({ decision: "respond", expected_action_hash: "ah-1", response: " Hanoi " })).toEqual({
      decision: "respond",
      expected_action_hash: "ah-1",
      response: "Hanoi",
    });
    for (const body of [
      { decision: "ask_more", expected_action_hash: "h" },
      { decision: "takeover", expected_action_hash: "h" },
      { decision: "approve" },
      { decision: "approve", expected_action_hash: "" },
      { decision: "approve", expected_action_hash: "h".repeat(129) },
      { decision: "approve", expected_action_hash: "h\u0000" },
      { decision: "deny", expected_action_hash: "h", response: "no" },
      { decision: "respond", expected_action_hash: "h" },
      { decision: "respond", expected_action_hash: "h", response: "   " },
      { decision: "respond", expected_action_hash: "h", response: "a".repeat(4001) },
      { decision: "respond", expected_action_hash: "h", response: "a\u0007b" },
      { decision: "approve", expected_action_hash: "h", force: true },
    ]) {
      expect(interactionResolveBody(body), JSON.stringify(body)).toBeNull();
    }
    expect(interactionResolveBody({ decision: "respond", expected_action_hash: "h", response: "😀".repeat(4000) })).not.toBeNull();
  });

  it("checks a decision's params before anything is sent", () => {
    const ok = { caseId: CASE, decision: "deny", expectedActionHash: "ah-1", idempotencyKey: KEY };
    expect(interactionResolveOf(ok)).toEqual({
      caseId: CASE,
      body: { decision: "deny", expected_action_hash: "ah-1" },
      idempotencyKey: KEY,
    });
    for (const bad of [
      { ...ok, caseId: "x" },
      { ...ok, idempotencyKey: "retry-1" },
      { ...ok, idempotencyKey: undefined },
      { ...ok, expectedActionHash: "" },
      { ...ok, decision: "respond" },
    ]) {
      expect(() => interactionResolveOf(bad), JSON.stringify(bad)).toThrow(ClientError);
    }
  });

  it("maps a case to named fields, leaving out approvers and the requester", () => {
    const c = mapInteractionCase(wireCase());
    expect(c).toMatchObject({
      id: CASE,
      code: "IC-1",
      kind: "approval",
      state: "pending",
      agentName: "Billing agent",
      actionHash: "ah-1",
      actionSummary: "Send the invoice",
      actionFacts: [{ label: "Recipient", value: "billing@acme.example", withheld: false }],
      deadline: Date.parse("2026-12-17T10:00:00Z"),
      canDecide: true,
    });
    expect(c).not.toHaveProperty("approvers");
    expect(c).not.toHaveProperty("requesterUserId");
    expect(mapInteractionCase(wireCase({ kind: "takeover" }))).toBeNull();
    expect(mapInteractionCase(wireCase({ id: "case-1" }))).toBeNull();
    expect(mapInteractionCase(wireCase({ state: "weird" }))?.state).toBe("unknown");
  });

  it("keeps a trace id only when it is a bare UUID", () => {
    expect(mapInteractionCase(wireCase({ trace_id: OTHER.toUpperCase() }))?.traceId).toBe(OTHER);
    for (const trace_id of [undefined, null, 7, "", "tr_1", `${OTHER}/x`, ` ${OTHER}`, "../audit"]) {
      expect(mapInteractionCase(wireCase({ trace_id }))?.traceId, String(trace_id)).toBe("");
    }
  });

  it("withholds a fact too large to show, whole, and stands in for facts past the bound", () => {
    const big = mapInteractionCase(wireCase({ action_facts: [{ label: "Plan", value: "x".repeat(65_537) }] }));
    expect(big?.actionFacts).toEqual([{ label: "Plan", value: "65537 bytes", withheld: true }]);
    const many = mapInteractionCase(wireCase({ action_facts: Array.from({ length: 20 }, (_, i) => ({ label: `L${i}`, value: "v" })) }));
    const facts = many?.actionFacts as { label: string; value: string; withheld: boolean }[];
    expect(facts).toHaveLength(16);
    expect(facts.at(-1)).toEqual({ label: MORE_FACTS_LABEL, value: "5 facts", withheld: true });
  });

  it("lists pending cases once, soonest deadline first, without an exec approval's case, and says when there is more", () => {
    const pages = [
      { cases: [wireCase({ deadline: "" }), wireCase({ id: OTHER, deadline: "2026-12-17T09:30:00Z" })], next_cursor: "n1" },
      {
        cases: [
          wireCase(),
          wireCase({ id: TASK, action_kind: "exec.command" }),
          wireCase({ id: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d", state: "approved" }),
        ],
      },
    ];
    const listed = mapInteractionPages(pages);
    expect(listed.cases.map((c) => c.id)).toEqual([OTHER, CASE]);
    expect(listed.more).toBe(true);
    expect(mapInteractionPages([{ cases: [] }, { cases: [], truncated: false }]).more).toBe(false);
  });

  it("tells a case of a kind it does not show from an answer that is not a case", () => {
    expect(mapInteractionOne({ case: wireCase() }).case).toMatchObject({ id: CASE });
    expect(mapInteractionOne({ case: wireCase({ kind: "takeover" }) })).toEqual({ case: null });
    for (const wrong of [
      undefined,
      null,
      [],
      {},
      { case: null },
      { case: "x" },
      { case: wireCase({ id: "7" }) },
      { case: wireCase({ kind: 3 }) },
    ]) {
      expect(mapInteractionOne(wrong)).toEqual({});
    }
  });

  it("says a decision stands only when the case's state follows from it", () => {
    expect(mapInteractionResolve("approve", { case: wireCase({ state: "executing" }) }).resolved).toBe(true);
    expect(mapInteractionResolve("deny", { case: wireCase({ state: "denied" }) }).resolved).toBe(true);
    expect(mapInteractionResolve("respond", { case: wireCase({ state: "responded" }) }).resolved).toBe(true);
    expect(mapInteractionResolve("approve", { case: wireCase({ state: "denied" }) }).resolved).toBe(false);
    expect(mapInteractionResolve("deny", { case: wireCase() }).resolved).toBe(false);
    expect(mapInteractionResolve("deny", {}).resolved).toBe(false);
  });

  it("reads back the case a conflict carried, rebuilt like any other", () => {
    const err = new RpcError({
      code: "FAILED_PRECONDITION",
      message: "",
      details: { relayCode: "interaction_conflict", reason: "already_resolved", case: wireCase({ state: "denied" }) },
    });
    expect(interactionConflictCase(err)).toMatchObject({ id: CASE, state: "denied" });
    expect(interactionConflictCase(new RpcError({ code: "FAILED_PRECONDITION", message: "" }))).toBeNull();
    expect(interactionReasonsFor("interaction_conflict")).toContain("action_mismatch");
    expect(interactionReasonsFor("interaction_forbidden")).toContain("approver_not_authorized");
    expect(interactionReasonsFor("approval_conflict")).toBeUndefined();
  });
});

describe("task stop and team task review", () => {
  const ID = "6b1f3c2a-1d4e-4f5a-9b8c-7d6e5f4a3b2c";
  const TEAM_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const key = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const ids = { teamId: TEAM_ID, taskId: ID, idempotencyKey: key };

  it("takes only an empty stop body", () => {
    expect(isTaskStopBody({})).toBe(true);
    for (const body of [{ reason: "x" }, [], null, "", undefined]) expect(isTaskStopBody(body)).toBe(false);
  });

  it("hands on a stop's task and key only", () => {
    expect(taskStopOf({ taskId: ID, idempotencyKey: key, reason: "x" })).toEqual({ taskId: ID, idempotencyKey: key });
    for (const raw of [{ taskId: ID }, { taskId: ID, idempotencyKey: "k" }, { taskId: "x", idempotencyKey: key }, null]) {
      expect(() => taskStopOf(raw)).toThrow(ClientError);
    }
  });

  it("rebuilds a review body from its one optional text, at most 2,000 characters once trimmed", () => {
    expect(teamReviewBody("approve", {})).toEqual({});
    expect(teamReviewBody("approve", { comment: " ok\n" })).toEqual({ comment: "ok" });
    expect(teamReviewBody("reject", { reason: "  " })).toEqual({});
    // Counted by character, not by UTF-16 unit.
    expect(teamReviewBody("reject", { reason: ` ${"\u{1f600}".repeat(2000)} ` })).toEqual({ reason: "\u{1f600}".repeat(2000) });
    for (const input of [
      { comment: "a".repeat(2001) },
      { reason: "x" },
      { comment: 1 },
      { comment: null },
      { comment: "\u0000" },
      { comment: "\ud800" },
      null,
    ]) {
      expect(teamReviewBody("approve", input)).toBeNull();
    }
  });

  it("checks a review's ids, key and text before anything is sent", () => {
    expect(teamReviewOf("approve", { ...ids, comment: "ok" })).toEqual({
      teamId: TEAM_ID,
      taskId: ID,
      body: { comment: "ok" },
      idempotencyKey: key,
    });
    for (const raw of [{ ...ids, teamId: "x" }, { ...ids, taskId: "x" }, { ...ids, idempotencyKey: "" }, { ...ids, reason: "x" }, null]) {
      expect(() => teamReviewOf("approve", raw)).toThrow(ClientError);
    }
  });

  it("counts a review as applied only when the returned task has the decision's status", () => {
    const answer = (status: string) => ({ task: { id: ID, subject: "Report", status } });
    expect(mapTeamReview("approve", answer("completed"), TEAM_ID)).toMatchObject({ reviewed: true, task: { team_id: TEAM_ID } });
    expect(mapTeamReview("reject", answer("cancelled"), TEAM_ID).reviewed).toBe(true);
    expect(mapTeamReview("approve", answer("cancelled"), TEAM_ID).reviewed).toBe(false);
    expect(mapTeamReview("reject", answer("in_review"), TEAM_ID).reviewed).toBe(false);
    expect(mapTeamReview("approve", {}, TEAM_ID)).toEqual({ reviewed: false, task: null });
  });

  it("rebuilds the task a closed review carried, or none", () => {
    const closed = new RpcError({
      code: "FAILED_PRECONDITION",
      message: "",
      details: { task: { id: ID, subject: "R", status: "completed" } },
    });
    expect(closedReviewTask(closed, TEAM_ID)).toMatchObject({ id: ID, team_id: TEAM_ID, status: "completed" });
    expect(closedReviewTask(new RpcError({ code: "X", message: "" }), TEAM_ID)).toBeNull();
    expect(closedReviewTask(new Error("x"), TEAM_ID)).toBeNull();
  });
});

describe("what a newer server adds to a case and a run", () => {
  const raw = { id: "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", kind: "consultation", action_kind: "ui_action.choice" };
  const option = { id: "pro", label: "Pro", description: "" };

  it("passes a choice on whole or not at all", () => {
    const choice = { title: "Plan", body: "", multi: false, options: [option] };
    expect(mapInteractionOne({ case: { ...raw, choice } }).case?.choice).toEqual(choice);
    for (const options of [[], [option, { id: "a,b", label: "x" }], [option, { label: "x" }]]) {
      expect(mapInteractionOne({ case: { ...raw, choice: { ...choice, options } } }).case).not.toHaveProperty("choice");
    }
  });

  it("names a run's trace only when the server sent a bare UUID", () => {
    expect(mapRunTimeline({ items: [], trace_id: raw.id }).traceId).toBe(raw.id);
    for (const trace_id of [undefined, "", "../x", 1]) expect(mapRunTimeline({ items: [], trace_id })).not.toHaveProperty("traceId");
  });
});
