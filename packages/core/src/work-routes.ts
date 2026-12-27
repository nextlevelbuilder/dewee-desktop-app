/**
 * The work group's routes of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/…`: approvals, the person's own tasks, team tasks and run
 * timelines) under the one rule every host applies: the web Worker and the clients here, the
 * desktop host in Rust (`work_*` in `auth/session.rs`). This module has no imports, so the
 * Worker can apply the same rule without bundling the rest of the core package.
 *
 * Served upstream, all behind the `work` scope and the workspace's `work` flag:
 * - `GET approvals?scope=mine|workspace&status&limit&offset` and `GET approvals/{id}?scope`:
 *   `mine` (the default) is what this person asked for; `workspace` needs task management.
 *   This client sends `workspace` only with `status=pending`, and a decided status only with
 *   `mine` and at most `DECIDED_APPROVALS_LIMIT` (`approvalsQuery`).
 * - `POST approvals/{id}/approve` `{command_hash, reason?}` and `/deny` `{command_hash, reason}`,
 *   each with an `Idempotency-Key`: a workspace owner or admin with task management only.
 *   `confirm_unknown_outcome` is never sent from this client. A workflow approval
 *   (`workflow_node`, `workflow_publish`) is served without a command or `command_hash`, so its
 *   decision is sent without one (`approvalDecisionBody`). A decision is addressed by the
 *   approval's row id when the client has one, and by the external id only when it has none.
 * - `GET tasks?mine=true&status&limit&offset` and `GET tasks/{uuid}`: the person's own tasks.
 * - `GET teams`, `GET teams/{uuid}/tasks?filter&limit&offset`, `GET teams/{uuid}/tasks/{uuid}`:
 *   team task reads, which need team management (`work.teams`).
 * - `POST tasks/{uuid}/stop` with an `Idempotency-Key`: stop one of the person's own running
 *   tasks. It needs the `workspace_controls` scope as well, and a workspace owner or admin
 *   (`work.task_stop`). The body takes no fields (`isTaskStopBody`), so no reason is sent. A task
 *   still running is a 503 that is safe to send again under the same key.
 * - `POST teams/{uuid}/tasks/{uuid}/approve` `{comment?}` and `/reject` `{reason?}`, each with an
 *   `Idempotency-Key`: decide a team task in review, which needs team management. A task no longer
 *   in review is a 409 `action_closed` that carries the task as it stands (`TEAM_REVIEW_CLOSED`).
 * - `GET runs/{run_id}/timeline?limit&offset`: one run's archived steps.
 * - `GET interactions?kind&state&limit&cursor`, `GET interactions/{uuid}` and
 *   `POST interactions/{uuid}/resolve` `{decision, expected_action_hash, response?}` with an
 *   `Idempotency-Key`: the questions and approvals an agent asked a person (interaction cases).
 *   The Gateway decides which cases each person sees and may decide. This client reads only
 *   `kind=approval` and `kind=consultation` (`interactionsQuery`): a live chat takeover needs
 *   `live.handle` and is answered in the console. It sends `approve`, `deny` and `respond`
 *   (`interactionResolveBody`), never `ask_more`.
 * Not wired: task creation (no route), and a case's takeover, ask-more, cancel or release.
 */

/**
 * An approval id as the upstream takes it: a row UUID or the external id an approval card
 * carries (`exec-<uuid>`). A value of dots only is refused too, so the id can only ever be one
 * path segment that names one approval.
 */
export const APPROVAL_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** A task or team id: a UUID in any case, as the upstream takes it. */
export const WORK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A run id. The upstream takes any printable ASCII token of up to 200 characters; this client
 * sends only the run ids the Gateway mints (letters, digits, `.`, `_`, `:` and `-`), never dots
 * only, so the id is always one path segment.
 */
export const RUN_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/**
 * The key one decision is sent under: a UUID in any case, never trimmed. The client makes one
 * when the person confirms; a host sends it again only when it resends the same request after a
 * refreshed sign-in. The upstream takes any 1 to 128 printable ASCII characters.
 */
export const DECISION_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The upstream's longest `command_hash`. */
export const COMMAND_HASH_MAX = 256;
/** The upstream's longest decision reason, in code points once trimmed. */
export const DECISION_REASON_MAX = 1000;
/** The upstream's largest decision body, in bytes. */
export const DECISION_BODY_MAX = 16 * 1024;

const DOTS_ONLY = /^\.+$/;
const COMMAND_HASH = /^[\x21-\x7e]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const REASON_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LONE_SURROGATE = /\p{Cs}/u;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isApprovalId(v: unknown): v is string {
  return typeof v === "string" && APPROVAL_ID.test(v) && !DOTS_ONLY.test(v);
}

export function isRunId(v: unknown): v is string {
  return typeof v === "string" && RUN_ID.test(v) && !DOTS_ONLY.test(v);
}

export function isWorkUuid(v: unknown): v is string {
  return typeof v === "string" && WORK_UUID.test(v);
}

export type ApprovalDecisionKind = "approve" | "deny";

/**
 * The approval types the Gateway serves without a command or `command_hash`: a workflow's
 * approval node (`workflow_node`) and a workflow publish (`workflow_publish`). The Gateway decides
 * them by the approval alone, and the workflow checks the decision again before it applies.
 */
export const WORKFLOW_APPROVAL_TYPES: ReadonlySet<string> = new Set(["workflow_node", "workflow_publish"]);

export function isWorkflowApprovalType(v: unknown): boolean {
  return typeof v === "string" && WORKFLOW_APPROVAL_TYPES.has(v);
}

/**
 * A decision body as it is forwarded: the hash as given, and the reason trimmed when there is
 * one. `command_hash` is absent only for a workflow approval served without one.
 */
export interface ApprovalDecisionBody {
  command_hash?: string;
  reason?: string;
}

/**
 * A decision as a client hands it to a host: the forwarded body, with `approval_type` in place of
 * `command_hash` for a workflow approval served without a hash, so the host can tell it from a
 * decision whose hash is missing. The type is never forwarded.
 */
export interface ApprovalDecisionInput extends ApprovalDecisionBody {
  approval_type?: string;
}

/**
 * The decision as a host takes it, or null when `input` is not one: `{command_hash, reason?}`,
 * or `{approval_type, reason?}` for a workflow approval, and nothing else. `command_hash` is
 * printable ASCII of at most `COMMAND_HASH_MAX` characters, taken as given, and required unless
 * `approval_type` names a workflow approval; `approval_type`, when given, is one of those.
 * `reason` is required to deny, at most `DECISION_REASON_MAX` code points once trimmed, and holds
 * no control character other than a line break or tab, nor a lone surrogate (it has no UTF-8
 * form, so the desktop host cannot carry it).
 */
export function approvalDecisionInput(kind: ApprovalDecisionKind, input: unknown): ApprovalDecisionInput | null {
  if (!isRec(input)) return null;
  for (const key of Object.keys(input)) if (key !== "command_hash" && key !== "reason" && key !== "approval_type") return null;
  const type = input.approval_type;
  if (type !== undefined && !isWorkflowApprovalType(type)) return null;
  const hash = input.command_hash;
  if (hash === undefined ? type === undefined : typeof hash !== "string" || hash.length > COMMAND_HASH_MAX || !COMMAND_HASH.test(hash)) {
    return null;
  }
  const raw = input.reason;
  if (raw !== undefined && typeof raw !== "string") return null;
  const reason = (raw ?? "").trim();
  if (REASON_CONTROL.test(reason) || LONE_SURROGATE.test(reason) || [...reason].length > DECISION_REASON_MAX) return null;
  if (kind === "deny" && reason === "") return null;
  return {
    ...(typeof hash === "string" ? { command_hash: hash } : { approval_type: type as string }),
    ...(reason ? { reason } : {}),
  };
}

/**
 * The decision body to forward upstream, or null when `input` is not one a host takes
 * (`approvalDecisionInput`). A workflow approval's type is checked, never forwarded.
 */
export function approvalDecisionBody(kind: ApprovalDecisionKind, input: unknown): ApprovalDecisionBody | null {
  const checked = approvalDecisionInput(kind, input);
  if (!checked) return null;
  const { approval_type: _type, ...body } = checked;
  return body;
}

/** A whole number in the upstream's shape (`^\d{1,6}$`) within `min`..`max`. */
const whole = (min: number, max: number) => (v: string) => /^\d{1,6}$/.test(v) && Number(v) >= min && Number(v) <= max;

/** The query keys each read takes, each at most once, non-empty and in the upstream's shape. */
export type QueryRules = Readonly<Record<string, (v: string) => boolean>>;

export const APPROVAL_STATUSES: readonly string[] = ["pending", "approved", "denied", "expired"];
/** An approval's status as the upstream serves and filters it. */
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
/** The statuses of a request that is no longer waiting: someone approved or denied it, or it ran out of time. */
export const DECIDED_APPROVAL_STATUSES: readonly ApprovalStatus[] = ["approved", "denied", "expired"];
/**
 * The most decided approvals one read asks for, and the most the requester's recent outcomes
 * show. A decided read only ever names the person's own approvals (`scope=mine`).
 */
export const DECIDED_APPROVALS_LIMIT = 20;

export function isApprovalStatus(v: unknown): v is ApprovalStatus {
  return typeof v === "string" && APPROVAL_STATUSES.includes(v);
}

export function isDecidedApprovalStatus(v: unknown): v is ApprovalStatus {
  return typeof v === "string" && (DECIDED_APPROVAL_STATUSES as readonly string[]).includes(v);
}
export const TASK_STATUSES: readonly string[] = ["running", "completed", "failed", "cancelled"];
export const TEAM_TASK_FILTERS: readonly string[] = ["active", "in_review", "completed", "all"];

export const APPROVALS_QUERY: QueryRules = {
  scope: (v) => v === "mine" || v === "workspace",
  status: (v) => APPROVAL_STATUSES.includes(v),
  limit: whole(1, 100),
  offset: whole(0, 10_000),
};
export const APPROVAL_QUERY: QueryRules = { scope: (v) => v === "mine" || v === "workspace" };
/** Only the person's own tasks are served (`mine=false` is a 400 upstream), so only `mine=true` is sent. */
export const TASKS_QUERY: QueryRules = {
  mine: (v) => v === "true",
  status: (v) => TASK_STATUSES.includes(v),
  limit: whole(1, 100),
  offset: whole(0, 10_000),
};
export const TEAMS_QUERY: QueryRules = { limit: whole(1, 100), offset: whole(0, 10_000) };
export const TEAM_TASKS_QUERY: QueryRules = {
  filter: (v) => TEAM_TASK_FILTERS.includes(v),
  limit: whole(1, 100),
  offset: whole(0, 10_000),
};
/** One below the upstream's per-read cap, and its bound on paging into one run. */
export const TIMELINE_QUERY: QueryRules = { limit: whole(1, 499), offset: whole(0, 100_000) };

/**
 * The query rebuilt from `entries` under `rules`, or null when any key is unknown, repeated or
 * out of shape. Nothing is forwarded as sent.
 */
export function workQuery(entries: Iterable<[string, string]>, rules: QueryRules): string | null {
  const out = new URLSearchParams();
  for (const [key, value] of entries) {
    const valid = Object.hasOwn(rules, key) ? rules[key] : undefined;
    if (!valid || out.has(key) || !valid(value)) return null;
    out.set(key, value);
  }
  const q = out.toString();
  return q ? `?${q}` : "";
}

/**
 * An approvals list query, rebuilt under `APPROVALS_QUERY`, or null when it is out of shape. A
 * read of decided approvals (`approved`, `denied` or `expired`) must also name only the person's
 * own (`scope=mine`, never the workspace's) and ask for at most `DECIDED_APPROVALS_LIMIT`, so the
 * outcome of someone else's request, with its reason, is never read for a requester's view. The
 * workspace-wide read is a decider's pending list only: without a status the upstream serves every
 * status, decided ones included, so `scope=workspace` must name `status=pending`.
 */
export function approvalsQuery(entries: Iterable<[string, string]>): string | null {
  const pairs = [...entries];
  const q = workQuery(pairs, APPROVALS_QUERY);
  if (q === null) return null;
  const params = new URLSearchParams(pairs);
  const status = params.get("status");
  if (params.get("scope") === "workspace") return status === "pending" ? q : null;
  if (!isDecidedApprovalStatus(status)) return q;
  const limit = params.get("limit");
  return params.get("scope") === "mine" && limit !== null && Number(limit) <= DECIDED_APPROVALS_LIMIT ? q : null;
}

/**
 * The relay codes of a decision the approval no longer takes as asked (409): `approval_conflict`
 * (its `details.reason` says why) and `approval_expired`.
 */
export const APPROVAL_CONFLICT_CODES: ReadonlySet<string> = new Set(["approval_conflict", "approval_expired"]);

/**
 * Why the workflow will not let this person approve a workflow approval (nextlevelbuilder/dewee#4427).
 * The read's `approve_blocked_reason` (sent with `approve_allowed: false`) and the `details.reason`
 * of a refused approve (409 `approval_conflict`) use the same codes. `requester_cannot_decide`: they
 * asked for this publish, so another owner or admin must approve it. `draft_changed`: the workflow
 * changed after the publish was requested. `optimizer_draft`: the draft is published by approving
 * its improvement suggestion. `invalid_scope`: the approval no longer names anything in the
 * workspace. Deny stays possible for each. Any other value is dropped, so a newer server's code
 * reads as a generic refusal.
 */
export const APPROVE_BLOCKED_REASONS = ["requester_cannot_decide", "draft_changed", "optimizer_draft", "invalid_scope"] as const;
export type ApproveBlockedReason = (typeof APPROVE_BLOCKED_REASONS)[number];

/** `value` when it is one of `APPROVE_BLOCKED_REASONS`, otherwise undefined. */
export function approveBlockedReasonOf(value: unknown): ApproveBlockedReason | undefined {
  return typeof value === "string" && (APPROVE_BLOCKED_REASONS as readonly string[]).includes(value)
    ? (value as ApproveBlockedReason)
    : undefined;
}

/**
 * The `details.reason` codes a decision conflict carries, the only ones a host passes on (never
 * the server's text): someone else decided first, the command changed since it was reviewed, the
 * command may not be approved, the key was used for another decision, an earlier run of the same
 * command never reported, the server would not take it, it expired, the workflow run it belonged
 * to was cancelled or ended so it was withdrawn (`approval_run_not_waiting`), or the workflow
 * refused this person's approve (`APPROVE_BLOCKED_REASONS`).
 */
export const APPROVAL_CONFLICT_REASONS: ReadonlySet<string> = new Set([
  ...APPROVE_BLOCKED_REASONS,
  "already_decided",
  "command_changed",
  "approve_not_allowed",
  "idempotency_key_reused",
  "confirmation_not_applicable",
  "approval_prior_outcome_unknown",
  "not_accepted",
  "expired",
  "approval_run_not_waiting",
]);

/**
 * The interaction case kinds this client reads. A live chat takeover is left out: answering one
 * needs `live.handle` and the live transcript, which only the console offers.
 */
export const INTERACTION_KINDS: readonly string[] = ["approval", "consultation"];
/** A case's states as the upstream serves and filters them. */
export const INTERACTION_STATES: readonly string[] = [
  "pending",
  "approved",
  "denied",
  "responded",
  "expired",
  "cancelled",
  "revoked",
  "executing",
  "completed",
  "failed",
];
/** The upstream's opaque page cursor. */
const INTERACTION_CURSOR = /^[A-Za-z0-9_-]{1,16}$/;
/** The upstream's largest page of cases. */
export const INTERACTIONS_LIMIT = 100;

export const INTERACTIONS_QUERY: QueryRules = {
  kind: (v) => INTERACTION_KINDS.includes(v),
  state: (v) => INTERACTION_STATES.includes(v),
  limit: whole(1, INTERACTIONS_LIMIT),
  cursor: (v) => INTERACTION_CURSOR.test(v),
};

/**
 * A cases list query, rebuilt under `INTERACTIONS_QUERY`, or null when it is out of shape. It
 * must name `kind`: without it the upstream lists live chat takeovers too.
 */
export function interactionsQuery(entries: Iterable<[string, string]>): string | null {
  const pairs = [...entries];
  const q = workQuery(pairs, INTERACTIONS_QUERY);
  if (q === null || !new URLSearchParams(pairs).has("kind")) return null;
  return q;
}

/** A case id: a UUID in any case, as the upstream takes it. */
export const isInteractionCaseId = isWorkUuid;

/** The decisions this client sends on a case. `ask_more` is not sent: no screen offers it. */
export type InteractionDecision = "approve" | "deny" | "respond";
export const INTERACTION_DECISIONS: readonly InteractionDecision[] = ["approve", "deny", "respond"];
/** The upstream's longest `expected_action_hash`. */
export const ACTION_HASH_MAX = 128;
/** The upstream's longest answer to a question, in code points once trimmed. */
export const INTERACTION_RESPONSE_MAX = 4000;

/** A resolve body as it is forwarded. */
export interface InteractionResolveBody {
  decision: InteractionDecision;
  expected_action_hash: string;
  response?: string;
}

/**
 * The resolve body to forward upstream, or null when `input` is not one: exactly `{decision,
 * expected_action_hash, response?}`. `decision` is one of `INTERACTION_DECISIONS`; the hash is
 * the case's action hash as served, printable ASCII of at most `ACTION_HASH_MAX` characters;
 * `response` is required to respond and refused otherwise, at most `INTERACTION_RESPONSE_MAX`
 * code points once trimmed, with no control character other than a line break or tab and no lone
 * surrogate.
 */
export function interactionResolveBody(input: unknown): InteractionResolveBody | null {
  if (!isRec(input)) return null;
  for (const key of Object.keys(input)) if (key !== "decision" && key !== "expected_action_hash" && key !== "response") return null;
  const decision = input.decision;
  if (typeof decision !== "string" || !(INTERACTION_DECISIONS as readonly string[]).includes(decision)) return null;
  const hash = input.expected_action_hash;
  if (typeof hash !== "string" || hash.length > ACTION_HASH_MAX || !COMMAND_HASH.test(hash)) return null;
  const raw = input.response;
  if (decision !== "respond") {
    return raw === undefined ? { decision: decision as InteractionDecision, expected_action_hash: hash } : null;
  }
  if (typeof raw !== "string") return null;
  const response = raw.trim();
  if (response === "" || REASON_CONTROL.test(response) || LONE_SURROGATE.test(response)) return null;
  if ([...response].length > INTERACTION_RESPONSE_MAX) return null;
  return { decision: "respond", expected_action_hash: hash, response };
}

/** The relay code of a decision a case no longer takes as asked (409); the answer carries the case as it stands. */
export const INTERACTION_CONFLICT = "interaction_conflict";
/** The relay code of a case this person may not see or decide (403). */
export const INTERACTION_FORBIDDEN = "interaction_forbidden";

/**
 * The `details.reason` codes an interaction conflict carries, the only ones a host passes on:
 * the case's action is not the one reviewed, it expired, it was already decided, the key was used
 * for an earlier decision, or the Gateway would not move it to the decided state.
 */
export const INTERACTION_CONFLICT_REASONS: ReadonlySet<string> = new Set([
  "action_mismatch",
  "case_expired",
  "already_resolved",
  "idempotency_key_reused",
  "invalid_transition",
]);

/**
 * The `details.reason` codes a refused case carries: this person is not one the case asked, or
 * answering it needs the live chat permission.
 */
export const INTERACTION_FORBIDDEN_REASONS: ReadonlySet<string> = new Set(["approver_not_authorized", "live_handle_required", "forbidden"]);

/**
 * True when `input` is a task stop's body as the upstream takes it: an empty object. The upstream
 * refuses any field, so a reason is never sent.
 */
export function isTaskStopBody(input: unknown): boolean {
  return isRec(input) && Object.keys(input).length === 0;
}

/** The two decisions on a team task in review. */
export type TeamReviewKind = "approve" | "reject";
export const TEAM_REVIEW_KINDS: readonly TeamReviewKind[] = ["approve", "reject"];
/** The upstream's longest review comment or reason, in code points once trimmed. */
export const TEAM_REVIEW_TEXT_MAX = 2000;

/** A review body as it is forwarded: a comment to approve or a reason to reject, each optional. */
export interface TeamReviewBody {
  comment?: string;
  reason?: string;
}

/**
 * The review body to forward upstream, or null when `input` is not one: exactly `{comment?}` to
 * approve or `{reason?}` to reject. The text is trimmed and left out when empty, holds at most
 * `TEAM_REVIEW_TEXT_MAX` code points, no control character other than a line break or tab, and no
 * lone surrogate.
 */
export function teamReviewBody(kind: TeamReviewKind, input: unknown): TeamReviewBody | null {
  if (!isRec(input)) return null;
  const field = kind === "approve" ? "comment" : "reason";
  for (const key of Object.keys(input)) if (key !== field) return null;
  const raw = input[field];
  if (raw === undefined) return {};
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (REASON_CONTROL.test(text) || LONE_SURROGATE.test(text) || [...text].length > TEAM_REVIEW_TEXT_MAX) return null;
  return text ? { [field]: text } : {};
}

/** The relay code of a review the team task no longer takes (409); `details.task` is the task as it stands. */
export const TEAM_REVIEW_CLOSED = "action_closed";

/**
 * The `details.reason` codes a closed review carries, the only ones a host passes on: the task
 * left review first, or it has no retries left.
 */
export const TEAM_REVIEW_CLOSED_REASONS: ReadonlySet<string> = new Set(["state_changed", "retry_budget_exhausted"]);

/** The reasons a host passes on for `code`, or undefined when that code carries none it keeps. */
export function interactionReasonsFor(code: string): ReadonlySet<string> | undefined {
  if (code === TEAM_REVIEW_CLOSED) return TEAM_REVIEW_CLOSED_REASONS;
  if (code === INTERACTION_CONFLICT) return INTERACTION_CONFLICT_REASONS;
  if (code === INTERACTION_FORBIDDEN) return INTERACTION_FORBIDDEN_REASONS;
  return undefined;
}
