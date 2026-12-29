/**
 * The work group of the first-party client relay (approvals, the person's own tasks, team tasks
 * and run timelines) translated to the Gateway shapes the shared work screens read, so the web
 * and desktop transports hand them the same shapes. Params are checked here under the rule
 * every host applies (`work-routes.ts`); each host checks them again.
 */
import { TRACE_ID } from "./client-relay";
import { relayCodeOf } from "./server-capabilities";
import { ClientError } from "./transport";
import {
  ACTION_HASH_MAX,
  type ApprovalDecisionInput,
  type ApprovalDecisionKind,
  type ApprovalStatus,
  approvalDecisionInput,
  approveBlockedReasonOf,
  DECIDED_APPROVAL_STATUSES,
  DECIDED_APPROVALS_LIMIT,
  DECISION_KEY,
  INTERACTION_KINDS,
  INTERACTION_RESPONSE_MAX,
  INTERACTION_STATES,
  type InteractionDecision,
  type InteractionResolveBody,
  interactionResolveBody,
  isApprovalId,
  isApprovalStatus,
  isDecidedApprovalStatus,
  isInteractionCaseId,
  isRunId,
  isWorkflowApprovalType,
  isWorkUuid,
  type TeamReviewBody,
  type TeamReviewKind,
  teamReviewBody,
} from "./work-routes";

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown, key: string): unknown[] => (isRec(v) && Array.isArray(v[key]) ? (v[key] as unknown[]) : []);
/** The relay's times are epoch seconds; the screens read epoch milliseconds. 0 (unset) stays 0. */
const ms = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v * 1000 : 0);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const nonNull = <T>(v: T | null): T[] => (v === null ? [] : [v]);

const invalid = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

/** Whose approvals a read asks for: the ones this person asked for, or the whole workspace's. */
export type ApprovalScope = "mine" | "workspace";

/**
 * The relay code a member without task management gets for a workspace-wide approvals read, and
 * for a decision: they may follow the approvals they asked for, never decide one.
 */
export const APPROVALS_FORBIDDEN = "workspace_approvals_forbidden";

/** The approval a request names (`id`), checked before anything is sent. */
export function approvalIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.id : undefined;
  if (!isApprovalId(id)) throw invalid("A valid approval is required.");
  return id;
}

/**
 * An approvals read's `status`, checked before anything is sent: one of the four the upstream
 * filters by, `pending` when none is given.
 */
export function approvalStatusOf(v: unknown): ApprovalStatus {
  if (v === undefined) return "pending";
  if (!isApprovalStatus(v)) throw invalid("A valid approval status is required.");
  return v;
}

/**
 * One decision as a client hands it to its host: the approval, the decision (`{command_hash,
 * reason?}`, or `{approval_type, reason?}` for a workflow approval served without a hash) and the
 * person's one key. The host checks it again and forwards it without the type.
 */
export interface ApprovalDecisionRequest {
  approvalId: string;
  body: ApprovalDecisionInput;
  idempotencyKey: string;
}

/**
 * A decision's params (`{id, commandHash, approvalType?, reason?, idempotencyKey}`), checked
 * before anything is sent: the hash is the one of the approval the person reviewed, and the key a
 * UUID. Only a workflow approval (`approvalType`) the server sent without a hash is decided
 * without one; any other approval needs its hash.
 */
export function approvalDecisionOf(kind: ApprovalDecisionKind, raw: unknown): ApprovalDecisionRequest {
  const approvalId = approvalIdOf(raw);
  const r = raw as Record<string, unknown>;
  const key = r.idempotencyKey;
  if (typeof key !== "string" || !DECISION_KEY.test(key)) throw invalid("A decision key is required.");
  const unhashedWorkflow = (r.commandHash === undefined || r.commandHash === "") && isWorkflowApprovalType(r.approvalType);
  const body = approvalDecisionInput(kind, {
    ...(unhashedWorkflow ? { approval_type: r.approvalType } : { command_hash: r.commandHash }),
    ...(r.reason === undefined ? {} : { reason: r.reason }),
  });
  if (!body) throw invalid(kind === "deny" ? "A reason is required to deny." : "The approval you reviewed is required.");
  return { approvalId, body, idempotencyKey: key };
}

/** A task's id (`taskId`), checked as a UUID before anything is sent. */
export function workTaskIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.taskId : undefined;
  if (!isWorkUuid(id)) throw invalid("A valid task is required.");
  return id;
}

/** One task stop as a client hands it to its host: the task and the person's one key. No reason is sent. */
export interface TaskStopRequest {
  taskId: string;
  idempotencyKey: string;
}

/** A stop's params (`{taskId, idempotencyKey}`), checked before anything is sent. */
export function taskStopOf(raw: unknown): TaskStopRequest {
  const taskId = workTaskIdOf(raw);
  const key = (raw as Record<string, unknown>).idempotencyKey;
  if (typeof key !== "string" || !DECISION_KEY.test(key)) throw invalid("A stop key is required.");
  return { taskId, idempotencyKey: key };
}

/** A team's id (`teamId`), checked as a UUID before anything is sent. */
export function workTeamIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.teamId : undefined;
  if (!isWorkUuid(id)) throw invalid("A valid team is required.");
  return id;
}

/** One review of a team task as a client hands it to its host. */
export interface TeamReviewRequest {
  teamId: string;
  taskId: string;
  body: TeamReviewBody;
  idempotencyKey: string;
}

/**
 * A review's params (`{teamId, taskId, comment?, idempotencyKey}` to approve, `reason?` in place
 * of `comment?` to reject), checked before anything is sent.
 */
export function teamReviewOf(kind: TeamReviewKind, raw: unknown): TeamReviewRequest {
  const teamId = workTeamIdOf(raw);
  const taskId = workTaskIdOf(raw);
  const { idempotencyKey: key, teamId: _team, taskId: _task, ...text } = raw as Record<string, unknown>;
  if (typeof key !== "string" || !DECISION_KEY.test(key)) throw invalid("A decision key is required.");
  const body = teamReviewBody(kind, text);
  if (!body) throw invalid(kind === "approve" ? "The comment cannot be sent." : "The reason cannot be sent.");
  return { teamId, taskId, body, idempotencyKey: key };
}

/** A run timeline read (`runId`, `limit` 1 to 499 when given), checked before anything is sent. */
export function runTimelineOf(raw: unknown): { runId: string; limit?: number } {
  const r = isRec(raw) ? raw : {};
  if (!isRunId(r.runId)) throw invalid("A valid run is required.");
  const limit = typeof r.limit === "number" && Number.isInteger(r.limit) ? Math.min(Math.max(r.limit, 1), 499) : undefined;
  return limit === undefined ? { runId: r.runId } : { runId: r.runId, limit };
}

/** The most evidence entries one approval keeps, and the longest key and value of one. */
const EVIDENCE_MAX_ENTRIES = 32;
const EVIDENCE_KEY_MAX = 64;
const EVIDENCE_VALUE_MAX = 2000;

/**
 * An approval's `evidence` (string to string, as the upstream serves it): only string entries
 * with a short key and value, and at most `EVIDENCE_MAX_ENTRIES` of them, so a screen reads named
 * keys from a bounded record. Anything else is dropped.
 */
function evidenceOf(v: unknown): Record<string, string> {
  if (!isRec(v)) return {};
  const out: Record<string, string> = {};
  let n = 0;
  for (const [key, value] of Object.entries(v)) {
    if (n >= EVIDENCE_MAX_ENTRIES) break;
    if (typeof value !== "string" || key.length > EVIDENCE_KEY_MAX || value.length > EVIDENCE_VALUE_MAX) continue;
    out[key] = value;
    n += 1;
  }
  return out;
}

/**
 * One approval in the Gateway's camelCase shape, times in epoch milliseconds. `id` is the
 * external id a chat card carries when there is one, so a card and the Inbox name the same
 * approval. `rowId` is the row id, which the upstream resolves for every approval type: a
 * decision is sent to it when there is one, and to the external id only when no row id is known.
 * `canDecide` says whether this person's read came from the
 * workspace-wide list (task management): only then is a decision offered. `approvalType` and
 * `evidence` say what a workflow approval is about, since it carries no command.
 */
export function mapApproval(raw: unknown, canDecide: boolean): Record<string, unknown> | null {
  if (!isRec(raw)) return null;
  const rowId = str(raw.id);
  const external = str(raw.external_id);
  const id = isApprovalId(external) ? external : rowId;
  if (!isApprovalId(id)) return null;
  const blocked = raw.approve_allowed === true ? undefined : approveBlockedReasonOf(raw.approve_blocked_reason);
  return {
    id,
    rowId,
    approvalType: str(raw.approval_type),
    commandSummary: str(raw.command_summary),
    command: str(raw.command),
    commandHash: str(raw.command_hash),
    approveAllowed: raw.approve_allowed === true,
    // Why the workflow withholds approve from this person: a known code only, and only while
    // approve is not allowed. Any other value is dropped, so the screen gives its generic line.
    ...(blocked ? { approveBlockedReason: blocked } : {}),
    agentId: str(raw.agent_id),
    riskClass: str(raw.risk_class),
    status: str(raw.status),
    displayState: str(raw.display_state),
    workingDirectory: str(raw.working_directory),
    matchedRule: str(raw.matched_rule),
    requestReason: str(raw.request_reason),
    expectedEffects: str(raw.expected_effects),
    requesterUserId: str(raw.requester_user_id),
    resolverUserId: str(raw.resolver_user_id),
    decisionReason: str(raw.decision_reason),
    executionOutcome: str(raw.execution_outcome),
    createdAt: ms(raw.created_at),
    expiresAt: ms(raw.expires_at),
    resolvedAt: ms(raw.resolved_at),
    expired: raw.expired === true,
    // Only an explicit `false` says the request can no longer be decided; a server that does not
    // send the field leaves the decision to `expired`, `expires_at` and the decision itself.
    actionable: raw.actionable !== false,
    evidence: evidenceOf(raw.evidence),
    canDecide,
  };
}

/**
 * The most items one work list read asks for. A host reads one page of that size, and `more`
 * says the server holds items beyond it, so a screen can say the list is cut off.
 */
export const WORK_LIST_LIMIT = 100;

/**
 * An approvals page as the Gateway's `{pending}` list the screens read. The server's `total` is
 * the length of this page, not a count of every match, and a page holds at most
 * `WORK_LIST_LIMIT` (the server's own cap), so `more` marks a full page: there may be more beyond
 * it. It counts the page as sent, before any unreadable item is dropped.
 */
export function mapApprovalList(raw: unknown, canDecide: boolean): { pending: Record<string, unknown>[]; more: boolean } {
  const page = list(raw, "approvals");
  return {
    pending: page.flatMap((a) => nonNull(mapApproval(a, canDecide))),
    more: page.length >= WORK_LIST_LIMIT,
  };
}

/** One approval (`{approval}`), or null when the answer is not one. */
export function mapApprovalOne(raw: unknown, canDecide: boolean): Record<string, unknown> | null {
  return mapApproval(isRec(raw) ? raw.approval : undefined, canDecide);
}

/**
 * A decision's answer. The upstream answers 200 only for this person's own decision now standing
 * on the approval (someone else's is a 409), so `resolved` is the approval's status matching it.
 */
export function mapApprovalDecision(kind: ApprovalDecisionKind, raw: unknown): { resolved: boolean; approval?: Record<string, unknown> } {
  const approval = mapApprovalOne(raw, true);
  const decided = kind === "approve" ? "approved" : "denied";
  return approval ? { resolved: approval.status === decided, approval } : { resolved: false };
}

/**
 * Reads approvals the way this person may see them: the workspace-wide list first, which a
 * decider (a workspace owner or admin with task management) reads; for anyone else the server
 * refuses it with `workspace_approvals_forbidden`, and the approvals they asked for are read
 * instead, marked as not theirs to decide. Any other failure is the caller's.
 */
export async function readApprovalsAs<T>(
  read: (scope: ApprovalScope) => Promise<unknown>,
  map: (raw: unknown, canDecide: boolean) => T,
): Promise<T> {
  try {
    return map(await read("workspace"), true);
  } catch (error) {
    if (relayCodeOf(error) !== APPROVALS_FORBIDDEN) throw error;
  }
  return map(await read("mine"), false);
}

/**
 * The reads behind a requester's recent outcomes, each of the person's own approvals only
 * (`scope=mine`): one per decided status, and the pending one too, because the upstream filters
 * by the stored status while it serves a request that ran out of time as `expired` before it is
 * stored so. Only what the server serves as decided is kept.
 */
export const DECIDED_APPROVAL_READS: readonly ApprovalStatus[] = [...DECIDED_APPROVAL_STATUSES, "pending"];

/** When a decided approval reached its outcome: its decision, else its expiry, else its request. */
const decidedAt = (a: Record<string, unknown>): number =>
  (a.resolvedAt as number) || (a.expiresAt as number) || (a.createdAt as number) || 0;

/**
 * This person's own approvals that are no longer waiting (`{decided}`), newest outcome first and
 * at most `DECIDED_APPROVALS_LIMIT`. `read(status)` reads the person's own approvals of one status
 * (`scope=mine`, never the workspace's), so another person's request or its decision reason is
 * never in it. Status, display state, reason, execution outcome and times are the server's, as
 * served: nothing is inferred from this device's clock. Any failed read fails the whole read.
 */
export async function readDecidedApprovals(
  read: (status: ApprovalStatus) => Promise<unknown>,
): Promise<{ decided: Record<string, unknown>[] }> {
  const pages = await Promise.all(DECIDED_APPROVAL_READS.map((status) => read(status)));
  const seen = new Set<string>();
  const decided: Record<string, unknown>[] = [];
  for (const page of pages) {
    for (const item of list(page, "approvals")) {
      const a = mapApproval(item, false);
      if (!a || !isDecidedApprovalStatus(a.status) || seen.has(a.id as string)) continue;
      seen.add(a.id as string);
      decided.push(a);
    }
  }
  decided.sort((a, b) => decidedAt(b) - decidedAt(a));
  return { decided: decided.slice(0, DECIDED_APPROVALS_LIMIT) };
}

/** One of the person's own tasks, in the Gateway's native task shape. */
function mapNativeTask(raw: unknown): Record<string, unknown> | null {
  if (!isRec(raw) || !isWorkUuid(raw.id)) return null;
  return {
    task_id: raw.id,
    subject: str(raw.subject),
    status: str(raw.status),
    display_state: str(raw.display_state),
    parent_agent_key: str(raw.agent_key),
    progress_percent: num(raw.progress_percent),
    ...(typeof raw.progress_step === "string" ? { progress_step: raw.progress_step } : {}),
    created_at: str(raw.created_at),
    updated_at: str(raw.updated_at),
    ...(typeof raw.completed_at === "string" ? { completed_at: raw.completed_at } : {}),
  };
}

/** The person's tasks; `more` is the server's `has_more`. */
export function mapNativeTaskList(raw: unknown): { tasks: Record<string, unknown>[]; more: boolean } {
  return { tasks: list(raw, "tasks").flatMap((t) => nonNull(mapNativeTask(t))), more: isRec(raw) && raw.has_more === true };
}

/** One task (`{task}`) as the native task itself, or an empty object the screen reads as unreadable. */
export function mapNativeTaskOne(raw: unknown): Record<string, unknown> {
  return mapNativeTask(isRec(raw) ? raw.task : undefined) ?? {};
}

export function mapWorkTeams(raw: unknown): { teams: Record<string, unknown>[] } {
  return {
    teams: list(raw, "teams").flatMap((t) => (isRec(t) && isWorkUuid(t.id) ? [{ id: t.id, name: str(t.name) }] : [])),
  };
}

/** A team task with its team's id, which the relay leaves out (the path names the team). */
function mapTeamTask(raw: unknown, teamId: string): Record<string, unknown> | null {
  if (!isRec(raw) || !isWorkUuid(raw.id)) return null;
  return {
    id: raw.id,
    team_id: teamId,
    identifier: str(raw.identifier),
    subject: str(raw.subject),
    description: str(raw.description),
    status: str(raw.status),
    progress_percent: num(raw.progress_percent),
    ...(typeof raw.progress_step === "string" ? { progress_step: raw.progress_step } : {}),
    owner_agent_key: str(raw.owner_agent_key),
    created_at: str(raw.created_at),
    updated_at: str(raw.updated_at),
  };
}

/**
 * One team's tasks. The server sends no count for them, so `more` marks a full page: there may be
 * more beyond it.
 */
export function mapWorkTeamTasks(raw: unknown, teamId: string): { tasks: Record<string, unknown>[]; more: boolean } {
  const page = list(raw, "tasks");
  return { tasks: page.flatMap((t) => nonNull(mapTeamTask(t, teamId))), more: page.length >= WORK_LIST_LIMIT };
}

export function mapWorkTeamTask(raw: unknown, teamId: string): { task: Record<string, unknown> | null } {
  return { task: mapTeamTask(isRec(raw) ? raw.task : undefined, teamId) };
}

/** The status a team task has once each decision applied. */
const TEAM_STATUS_AFTER: Readonly<Record<TeamReviewKind, string>> = { approve: "completed", reject: "cancelled" };

/**
 * A review's answer (`{task}`). A replayed key answers 200 with the task as it is now, so
 * `reviewed` is the returned task's status matching the decision, never the 200 alone.
 */
export function mapTeamReview(
  kind: TeamReviewKind,
  raw: unknown,
  teamId: string,
): { reviewed: boolean; task: Record<string, unknown> | null } {
  const { task } = mapWorkTeamTask(raw, teamId);
  return { reviewed: task?.status === TEAM_STATUS_AFTER[kind], task };
}

/**
 * The team task a refused review carried (409 `action_closed` answers it as it stands), as a host
 * passed it on in `details.task`, rebuilt like any other team task; null when there is none.
 */
export function closedReviewTask(err: unknown, teamId: string): Record<string, unknown> | null {
  const details = isRec(err) ? err.details : undefined;
  return isRec(details) ? mapTeamTask(details.task, teamId) : null;
}

/**
 * A run's steps; the relay sends no previews, content or metadata. `more` is the server's
 * `has_more`: the run has steps past this page.
 */
export function mapRunTimeline(raw: unknown): { items: Record<string, unknown>[]; more: boolean; traceId?: string } {
  // Named only when this sign-in may read that trace (the server's own rule); it grants nothing.
  const trace = isRec(raw) && typeof raw.trace_id === "string" && TRACE_ID.test(raw.trace_id) ? raw.trace_id.toLowerCase() : "";
  return {
    ...(trace ? { traceId: trace } : {}),
    more: isRec(raw) && raw.has_more === true,
    items: list(raw, "items").flatMap((i) =>
      isRec(i) && typeof i.id === "string" && i.id !== ""
        ? [
            {
              id: i.id,
              seq: num(i.seq),
              item_type: str(i.type),
              ...(typeof i.status === "string" ? { status: i.status } : {}),
              ...(typeof i.title === "string" ? { title: i.title } : {}),
              ...(typeof i.tool_name === "string" ? { tool_name: i.tool_name } : {}),
              created_at: str(i.created_at),
            },
          ]
        : [],
    ),
  };
}

/**
 * The action kind of an exec approval's case. Such a case mirrors an approval the approvals list
 * already shows (and decides with its command hash), so the case list leaves it out rather than
 * offer the same request twice.
 */
export const EXEC_CASE_ACTION_KIND = "exec.command";

/**
 * The action kind of a question with set options (`ui_action.choice`). The server takes only its
 * option ids as an answer (joined by commas where several may be picked). The case detail carries
 * the options to the person asked; without them (an older server, or anyone else) the screens show
 * the question and send the person to where it was asked.
 */
export const CHOICE_CASE_ACTION_KIND = "ui_action.choice";

/** The reads behind the case list: one per kind this client shows, pending cases only, one full page each. */
export const INTERACTION_LIST_READS: readonly string[] = INTERACTION_KINDS;

/** A case id (`caseId`), checked as a UUID before anything is sent. */
export function interactionCaseIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.caseId : undefined;
  if (!isInteractionCaseId(id)) throw invalid("A valid case is required.");
  return id;
}

/** One case decision as a client hands it to its host: the case, the forwarded body and the person's one key. */
export interface InteractionResolveRequest {
  caseId: string;
  body: InteractionResolveBody;
  idempotencyKey: string;
}

/**
 * A case decision's params (`{caseId, decision, expectedActionHash, response?, idempotencyKey}`),
 * checked before anything is sent: the hash is the one of the case the person reviewed, and the
 * key a UUID made when they confirmed.
 */
export function interactionResolveOf(raw: unknown): InteractionResolveRequest {
  const caseId = interactionCaseIdOf(raw);
  const r = raw as Record<string, unknown>;
  const key = r.idempotencyKey;
  if (typeof key !== "string" || !DECISION_KEY.test(key)) throw invalid("A decision key is required.");
  const body = interactionResolveBody({
    decision: r.decision,
    expected_action_hash: r.expectedActionHash,
    ...(r.response === undefined ? {} : { response: r.response }),
  });
  if (!body) throw invalid(r.decision === "respond" ? "An answer is required." : "The case you reviewed is required.");
  return { caseId, body, idempotencyKey: key };
}

/** The upstream's bounds on one case's facts: a value past this many UTF-16 units is withheld, never cut. */
const FACTS_MAX = 16;
const FACT_VALUE_MAX = 65_536;
const FACT_LABEL_MAX = 64;
/** The withheld stand-in for facts past the bound. */
export const MORE_FACTS_LABEL = "more_facts";
const CASE_TEXT_MAX = 500;
const CASE_ID_MAX = 255;
const CASE_CODE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;

const bounded = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const caseCode = (v: unknown): string => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return CASE_CODE.test(s) ? s : "";
};
/** An ISO time as epoch milliseconds; unset or unreadable is 0. */
const instantMs = (v: unknown): number => {
  if (typeof v !== "string" || v.length > 64) return 0;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
};

/**
 * One fact of the action, passed on whole or withheld with its size, never cut, so a person never
 * approves part of an action. A withheld fact makes the case deny-only.
 */
function mapFacts(v: unknown): { label: string; value: string; withheld: boolean }[] {
  const facts = (Array.isArray(v) ? v : []).flatMap((f) => {
    if (!isRec(f)) return [];
    const label = bounded(f.label, FACT_LABEL_MAX).trim();
    const value = typeof f.value === "string" ? f.value : "";
    if (label === "" || value === "") return [];
    if (value.length > FACT_VALUE_MAX) return [{ label, value: `${new TextEncoder().encode(value).length} bytes`, withheld: true }];
    return [{ label, value, withheld: f.withheld === true }];
  });
  if (facts.length <= FACTS_MAX) return facts;
  const kept = facts.slice(0, FACTS_MAX - 1);
  return [...kept, { label: MORE_FACTS_LABEL, value: `${facts.length - kept.length} facts`, withheld: true }];
}

const CHOICE_OPTIONS_MAX = 100;

/**
 * The options of a private choice, or null. All of them or none: an option this client cannot
 * show or send (no id, or a comma, which separates answers) would hide a real answer.
 */
function mapChoice(v: unknown): Record<string, unknown> | null {
  if (!isRec(v) || !Array.isArray(v.options) || v.options.length === 0 || v.options.length > CHOICE_OPTIONS_MAX) return null;
  const options = v.options.flatMap((o) =>
    isRec(o) && typeof o.id === "string" && o.id !== "" && o.id === o.id.trim() && !o.id.includes(",") && o.id.length <= CASE_ID_MAX
      ? [{ id: o.id, label: bounded(o.label, CASE_TEXT_MAX) || o.id, description: bounded(o.description, INTERACTION_RESPONSE_MAX) }]
      : [],
  );
  if (options.length !== v.options.length) return null;
  return { title: bounded(v.title, CASE_TEXT_MAX), body: bounded(v.body, INTERACTION_RESPONSE_MAX), multi: v.multi === true, options };
}

/**
 * One case as the screens read it, rebuilt from named fields of the relay's snake_case, times in
 * epoch milliseconds, or null when it is not one this client shows: a kind other than
 * `INTERACTION_KINDS` (a takeover, or a kind this build does not know) or an id that is not a
 * UUID. Approver lists, notification rows and events are never served to the client; the
 * requester and run stay out too, since no screen here names them.
 */
export function mapInteractionCase(raw: unknown): Record<string, unknown> | null {
  if (!isRec(raw) || !isInteractionCaseId(raw.id)) return null;
  const kind = str(raw.kind);
  if (!INTERACTION_KINDS.includes(kind)) return null;
  const state = str(raw.state);
  const choice = mapChoice(raw.choice);
  return {
    ...(choice ? { choice } : {}),
    id: raw.id.toLowerCase(),
    code: bounded(raw.code, 16),
    kind,
    state: INTERACTION_STATES.includes(state) ? state : "unknown",
    agentName: bounded(raw.agent_name, CASE_ID_MAX),
    agentKey: bounded(raw.agent_key, CASE_ID_MAX),
    actionKind: bounded(raw.action_kind, 128),
    actionHash: bounded(raw.action_hash, ACTION_HASH_MAX),
    actionSummary: bounded(raw.action_summary, CASE_TEXT_MAX),
    actionFacts: mapFacts(raw.action_facts),
    risk: ["low", "medium", "high", "critical"].includes(str(raw.risk)) ? str(raw.risk) : "",
    deadline: instantMs(raw.deadline),
    decision: caseCode(raw.decision),
    decidedBy: bounded(raw.decided_by, CASE_ID_MAX),
    decidedAt: instantMs(raw.decided_at),
    canDecide: raw.can_decide === true,
    createdAt: instantMs(raw.created_at),
    updatedAt: instantMs(raw.updated_at),
    // Detail only: the answer given to a question, and why a case closed.
    response: bounded(raw.response, INTERACTION_RESPONSE_MAX * 4),
    closedReason: caseCode(raw.closed_reason),
    // The trace of the run that asked; empty when the server named none or not a bare UUID.
    traceId: typeof raw.trace_id === "string" && TRACE_ID.test(raw.trace_id) ? raw.trace_id.toLowerCase() : "",
  };
}

/**
 * The open cases this person may act on, from one page per kind (`INTERACTION_LIST_READS`,
 * `state=pending`): pending cases of a shown kind only, never an exec approval's mirror
 * (`EXEC_CASE_ACTION_KIND`), each once, the soonest deadline first and then the oldest. `more`
 * says a page was cut off (a next cursor, or the server's own bound on what it scanned).
 */
export function mapInteractionPages(pages: readonly unknown[]): { cases: Record<string, unknown>[]; more: boolean } {
  const seen = new Set<string>();
  const cases: Record<string, unknown>[] = [];
  let more = false;
  for (const page of pages) {
    if (isRec(page) && ((typeof page.next_cursor === "string" && page.next_cursor !== "") || page.truncated === true)) more = true;
    for (const item of list(page, "cases")) {
      const c = mapInteractionCase(item);
      if (c?.state !== "pending" || c.actionKind === EXEC_CASE_ACTION_KIND || seen.has(c.id as string)) continue;
      seen.add(c.id as string);
      cases.push(c);
    }
  }
  const due = (c: Record<string, unknown>) => (c.deadline as number) || Number.MAX_SAFE_INTEGER;
  cases.sort((a, b) => due(a) - due(b) || (a.createdAt as number) - (b.createdAt as number));
  return { cases, more };
}

/**
 * One case (`{case}`). `{case: null}` is a case of a kind this client does not show; an answer that
 * is not a case at all (no `case`, no usable id or kind) has no `case` key, so the screens report a
 * reply they cannot read rather than a request that is gone.
 */
export function mapInteractionOne(raw: unknown): { case?: Record<string, unknown> | null } {
  const given = isRec(raw) ? raw.case : undefined;
  const mapped = mapInteractionCase(given);
  if (mapped !== null) return { case: mapped };
  const otherKind = isRec(given) && isInteractionCaseId(given.id) && str(given.kind) !== "" && !INTERACTION_KINDS.includes(str(given.kind));
  return otherKind ? { case: null } : {};
}

/** The states after which a person's decision stands, as the upstream reads them: an approved case goes on to run. */
const STATES_AFTER: Readonly<Record<InteractionDecision, readonly string[]>> = {
  approve: ["approved", "executing", "completed", "failed"],
  deny: ["denied"],
  respond: ["responded"],
};

/**
 * A decision's answer (`{case}`). The upstream answers 200 only once the decision applied, so
 * `resolved` is the returned case's state matching it; anything else is left to a re-read.
 */
export function mapInteractionResolve(
  decision: InteractionDecision,
  raw: unknown,
): { resolved: boolean; case: Record<string, unknown> | null } {
  const c = mapInteractionCase(isRec(raw) ? raw.case : undefined);
  return { resolved: c !== null && STATES_AFTER[decision].includes(c.state as string), case: c };
}

/**
 * The case a refused decision carried (409 `interaction_conflict` answers it as it stands), as a
 * host passed it on in `details.case`, rebuilt like any other case; null when there is none.
 */
export function interactionConflictCase(err: unknown): Record<string, unknown> | null {
  const details = isRec(err) ? err.details : undefined;
  return isRec(details) ? mapInteractionCase(details.case) : null;
}
