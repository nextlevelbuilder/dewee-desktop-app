import { type Availability, isApprovalId, RpcError, type TeamReviewKind, type Transport } from "@dewee/core";
import { onlineManager, type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { createStore, type StoreApi, useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { scopeOf } from "../conversation/scope";
import { holdApprove, useApproveHoldKey } from "./approve-holds";
import { type CaseOutcome, caseOutcome, type InteractionCase, parseCase, parseCaseList, parseCaseOne } from "./interactions";
import { type SideEffectOutcome, sideEffectOutcome } from "./outcome";
import {
  isResolved,
  listHasMore,
  type NativeState,
  parseApprovalList,
  parseDecidedList,
  parseNativeTask,
  parseNativeTaskList,
  parseNativeTaskOne,
} from "./parse";
import {
  parseTeamList,
  parseTeamTask,
  parseTeamTaskList,
  parseTeamTaskOne,
  parseTimeline,
  parseTimelineMore,
  parseTimelineTraceId,
} from "./parse-team";
import { type ReviewOutcome, reviewOutcome } from "./review-outcome";

/**
 * Whose work-lane data a key holds: the signed-in workspace and principal, in the
 * same `workspace:principal` form the conversation lane uses for its keys.
 */
export type WorkScope = string;

const WORK = "work";
const base = (s: WorkScope) => [WORK, s] as const;

/**
 * Every work-lane key is `["work", scope, ...]`, like the conversation lane's
 * `["conversation", scope, ...]`, so a workspace or account switch never reads the
 * previous session's approvals, tasks or side-effect outcomes.
 */
export const workKeys = {
  approvals: (s: WorkScope) => [...base(s), "approvals"] as const,
  decided: (s: WorkScope) => [...base(s), "decided"] as const,
  native: (s: WorkScope) => [...base(s), "native"] as const,
  nativeOne: (s: WorkScope, id: string) => [...base(s), "native", id] as const,
  teams: (s: WorkScope) => [...base(s), "teams"] as const,
  teamTasks: (s: WorkScope, teamId: string) => [...base(s), "team-tasks", teamId] as const,
  teamTask: (s: WorkScope, teamId: string, taskId: string) => [...base(s), "team-tasks", teamId, taskId] as const,
  timeline: (s: WorkScope, runId: string) => [...base(s), "timeline", runId] as const,
  interactions: (s: WorkScope) => [...base(s), "interactions"] as const,
  interaction: (s: WorkScope, caseId: string) => [...base(s), "interactions", caseId] as const,
  decide: (s: WorkScope) => [...base(s), "decide"] as const,
  resolve: (s: WorkScope) => [...base(s), "resolve"] as const,
  stop: (s: WorkScope) => [...base(s), "stop"] as const,
  review: (s: WorkScope) => [...base(s), "review"] as const,
};

const fromOtherScope = (key: readonly unknown[] | undefined, s: WorkScope) => key?.[0] === WORK && key[1] !== s;

type AttemptKind = "decide" | "stop" | "resolve" | "review";

/**
 * One decision or stop request, kept per session scope and item. It is written by the
 * request itself, so it outlives the dialog that sent it, the screen remounting and a
 * session-wide reset of the mutation cache. That keeps a request sent before a switch
 * pending, then answered, when its session comes back, instead of offering it again.
 */
interface Attempt {
  scope: WorkScope;
  kind: AttemptKind;
  id: string;
  variables: unknown;
  /** When the request was sent, to tell a later attempt from an earlier one. */
  at: number;
  settled: boolean;
  outcome?: unknown;
  /** A dialog has shown the answer; see `useLastSettled`. */
  shown?: boolean;
}

type Attempts = Record<string, Attempt>;

// One registry per runtime query client, so separate app instances never share requests.
const attemptStores = new WeakMap<QueryClient, StoreApi<Attempts>>();
function attemptsOf(qc: QueryClient): StoreApi<Attempts> {
  let store = attemptStores.get(qc);
  if (!store) {
    store = createStore<Attempts>(() => ({}));
    attemptStores.set(qc, store);
  }
  return store;
}

const attemptKey = (scope: WorkScope, kind: AttemptKind, id: string) => JSON.stringify([scope, kind, id]);

let lastAt = 0;
function beginAttempt(qc: QueryClient, scope: WorkScope, kind: AttemptKind, id: string, variables: unknown): number {
  // Strictly increasing, so a later attempt always sorts after an earlier one.
  const at = Math.max(Date.now(), lastAt + 1);
  lastAt = at;
  attemptsOf(qc).setState({ [attemptKey(scope, kind, id)]: { scope, kind, id, variables, at, settled: false } });
  return at;
}

function settleAttempt(qc: QueryClient, scope: WorkScope, kind: AttemptKind, id: string, at: number, outcome: unknown) {
  const store = attemptsOf(qc);
  const key = attemptKey(scope, kind, id);
  const current = store.getState()[key];
  if (current?.at === at) store.setState({ [key]: { ...current, settled: true, outcome } });
}

/** Mark an answer as shown, unless a later attempt has replaced it. */
function markShown(qc: QueryClient, key: string, at: number) {
  const store = attemptsOf(qc);
  const current = store.getState()[key];
  if (current?.at === at && current.settled && !current.shown) store.setState({ [key]: { ...current, shown: true } });
}

/** Remove one answered attempt, unless a later attempt has replaced it. */
function forgetAttempt(qc: QueryClient, key: string, at: number) {
  const store = attemptsOf(qc);
  const all = store.getState();
  const current = all[key];
  if (current?.at !== at || !current.settled) return;
  store.setState(Object.fromEntries(Object.entries(all).filter(([k]) => k !== key)), true);
}

/**
 * An answer that needs no re-check. An unknown outcome is not final: it keeps coming back,
 * with its re-check, until the person acts on it, so nothing is resent before it is reconciled.
 */
function isFinal(outcome: unknown): boolean {
  const kind = (outcome as { kind?: unknown } | null | undefined)?.kind;
  return kind !== "unknown" && kind !== "prior-unknown";
}

/**
 * Send one side effect and record it for its session. The server state is re-read before
 * the answer is recorded, so the answer and the re-check arrive together when online.
 * Nothing here depends on mutation callbacks, which a session reset may strip.
 * A failure is explained as a side effect (`sideEffectOutcome`): it is never sent again
 * from here, and an unknown outcome is reconciled by the re-check.
 */
async function sendAttempt<O, F = SideEffectOutcome>(
  qc: QueryClient,
  transport: Pick<Transport, "state">,
  scope: WorkScope,
  kind: AttemptKind,
  id: string,
  variables: unknown,
  send: () => Promise<O>,
  recheck: () => Promise<unknown> | undefined,
  explain: (err: unknown, connection: ReturnType<Transport["state"]>) => F = sideEffectOutcome as never,
): Promise<O | F> {
  const at = beginAttempt(qc, scope, kind, id, variables);
  let outcome: O | F;
  try {
    outcome = await send();
  } catch (err) {
    outcome = explain(err, transport.state());
  }
  try {
    await recheck();
  } finally {
    settleAttempt(qc, scope, kind, id, at, outcome);
  }
  return outcome;
}

/**
 * Drop work-lane data that belongs to another session: cached reads, and answered side
 * effects with their reasons. A side effect still in flight stays recorded under its own
 * session, so that session still sees it as pending if it comes back.
 */
export function clearOtherWorkScopes(qc: QueryClient, s: WorkScope) {
  const predicate = (q: { queryKey: readonly unknown[] }) => fromOtherScope(q.queryKey, s);
  void qc.cancelQueries({ predicate });
  qc.removeQueries({ predicate });
  const mutations = qc.getMutationCache();
  for (const m of mutations.findAll({ predicate: (m) => fromOtherScope(m.options.mutationKey, s) })) {
    if (m.state.status !== "pending") mutations.remove(m);
  }
  const store = attemptsOf(qc);
  const all = store.getState();
  const kept = Object.fromEntries(Object.entries(all).filter(([, a]) => a.scope === s || !a.settled));
  if (Object.keys(kept).length !== Object.keys(all).length) store.setState(kept, true);
}

// One session subscription per query client, shared by every mounted work hook, so the
// cleanup runs once per session change rather than once per hook instance.
const watchers = new WeakMap<QueryClient, { count: number; stop: () => void }>();
function watchSession(qc: QueryClient): () => void {
  let watcher = watchers.get(qc);
  if (!watcher) {
    let current = scopeOf(useSession.getState());
    clearOtherWorkScopes(qc, current);
    const stop = useSession.subscribe((s) => {
      const next = scopeOf(s);
      if (next === current) return;
      current = next;
      clearOtherWorkScopes(qc, next);
    });
    watcher = { count: 0, stop };
    watchers.set(qc, watcher);
  }
  const held = watcher;
  held.count += 1;
  return () => {
    held.count -= 1;
    if (held.count === 0) {
      held.stop();
      watchers.delete(qc);
    }
  };
}

/** The current session's scope. While any work hook is mounted, other sessions' work-lane data is cleared on each change. */
export function useWorkScope(): WorkScope {
  const scope = useSession(scopeOf);
  const qc = useQueryClient();
  useEffect(() => watchSession(qc), [qc]);
  return scope;
}

/**
 * Work-lane data is read only for a signed-in session. Before the identity is known the
 * scope is the signed-out one, and data fetched then would be cached under that key.
 */
const useSignedIn = () => useSession((s) => s.user !== null);

/**
 * One decision as the person confirmed it. `commandHash` is the reviewed command's, so the server
 * refuses the decision when the command changed since. A workflow approval is served without one
 * (empty), and its `approvalType` lets the decision go without it; any other needs the hash.
 */
/**
 * One decision. `id` is the approval as the screens name it (`Approval.id`): the attempt and any
 * hold on approving again are kept under it. `rowId`, when the approval has one, is the id the
 * decision is sent to, since the server resolves a row id for every approval type.
 */
export type Decision =
  | { id: string; rowId?: string; kind: "approve"; commandHash: string; approvalType?: string; reason?: string }
  | { id: string; rowId?: string; kind: "deny"; commandHash: string; approvalType?: string; reason: string };

/** A fresh key for one confirmed decision: the server takes the same decision once per key. */
export const decisionKey = (): string => globalThis.crypto.randomUUID();

/** One stop as the person confirmed it. Its request key is chosen when it is sent (`useStopTask`). */
export interface StopRequest {
  taskId: string;
}

/**
 * The keys of stops Dewee never confirmed, per runtime query client, by session scope and task.
 * They outlive the dialog and the answers it forgets, so a later stop of the same task is still
 * the same request.
 */
const unconfirmedStops = new WeakMap<QueryClient, Map<string, string>>();

/**
 * Keep or drop a stop's key once its outcome is known. An unknown outcome keeps it. A repeat Dewee
 * never took (paused, not sent, signed out) keeps the key it repeated, since the first request is
 * still unconfirmed. Any other answer settles the request.
 */
function settleStopKey(qc: QueryClient, id: string, key: string, repeated: boolean, kind: StopOutcome["kind"]) {
  const keys = unconfirmedStops.get(qc) ?? new Map<string, string>();
  unconfirmedStops.set(qc, keys);
  const notTaken = kind === "paused" || kind === "not-sent" || kind === "signed-out";
  if (kind === "unknown" || kind === "prior-unknown" || (repeated && notTaken)) keys.set(id, key);
  else keys.delete(id);
}

/** A stop answer adds one case: the task had already ended by itself. */
export type StopOutcome = SideEffectOutcome | { kind: "finished"; state: Extract<NativeState, "completed" | "failed"> };

/**
 * Ids with a side effect still waiting for the server in this session. Survives the
 * dialog closing and the screen remounting, so a second decision or stop for the same
 * item cannot be sent meanwhile.
 */
function usePendingIds(kind: AttemptKind): Set<string> {
  const scope = useWorkScope();
  const ids = useStore(
    attemptsOf(useQueryClient()),
    useShallow((all: Attempts) =>
      Object.values(all)
        .filter((a) => a.scope === scope && a.kind === kind && !a.settled)
        .map((a) => a.id),
    ),
  );
  return useMemo(() => new Set(ids), [ids]);
}

export const usePendingDecisions = () => usePendingIds("decide");
export const usePendingStops = () => usePendingIds("stop");

export interface Settled<V, O> {
  variables: V;
  outcome: O;
  /** When the request was sent, to tell a later attempt from an earlier one. */
  at: number;
}

/**
 * The latest answered side effect for one item in this session, for the dialog that
 * calls it. Each dialog mounts this once per opening.
 *
 * - An answer no dialog has shown yet, such as one that arrived after its dialog closed,
 *   is shown when the dialog reopens.
 * - A final answer an earlier dialog already showed is not shown again: the reopened
 *   dialog starts fresh and the entry is removed. This holds however the earlier dialog
 *   ended, whether closed or left by navigating away.
 * - An unknown outcome is kept and shown again with its re-check until it is reconciled.
 *
 * Every write happens in an effect and names the attempt's time, so a repeated effect
 * (StrictMode) or a later attempt for the same item is never affected.
 */
function useLastSettled<V, O>(kind: AttemptKind, id: string): Settled<V, O> | undefined {
  const scope = useWorkScope();
  const qc = useQueryClient();
  const store = attemptsOf(qc);
  const key = attemptKey(scope, kind, id);
  const attempt = useStore(store, (all: Attempts) => all[key]);
  // Decided once, when the dialog opens: the final answer an earlier dialog already showed.
  const [staleAt] = useState(() => {
    const a = store.getState()[key];
    return a?.settled && a.shown && isFinal(a.outcome) ? a.at : undefined;
  });
  const current = attempt?.settled && attempt.at !== staleAt ? attempt : undefined;
  const shownAt = current?.at;
  useEffect(() => {
    if (staleAt !== undefined) forgetAttempt(qc, key, staleAt);
  }, [qc, key, staleAt]);
  useEffect(() => {
    if (shownAt !== undefined) markShown(qc, key, shownAt);
  }, [qc, key, shownAt]);
  return current ? { variables: current.variables as V, outcome: current.outcome as O, at: current.at } : undefined;
}

export const useLastDecision = (id: string) => useLastSettled<Decision, SideEffectOutcome>("decide", id);
export const usePendingResolves = () => usePendingIds("resolve");
export const useLastResolve = (caseId: string) => useLastSettled<CaseDecision, CaseOutcome>("resolve", caseId);
/** The review of one team task still waiting for the server in this session, if any. */
export function usePendingReview(taskId: string): TeamReview | undefined {
  const scope = useWorkScope();
  const attempt = useStore(attemptsOf(useQueryClient()), (all: Attempts) => all[attemptKey(scope, "review", taskId)]);
  return attempt && !attempt.settled ? (attempt.variables as TeamReview) : undefined;
}
export const useLastReview = (taskId: string) => useLastSettled<TeamReview, ReviewOutcome>("review", taskId);
export const useLastStop = (taskId: string) => useLastSettled<StopRequest, StopOutcome>("stop", taskId);

/**
 * Re-read server state after a side effect. Online, the mutation waits for it so the
 * answer and the re-check arrive together. Offline the refetch pauses until the
 * connection returns, so the answer shows at once and the dialog says it is waiting.
 */
function reconcile(qc: QueryClient, ...filters: { queryKey: readonly unknown[]; exact?: boolean }[]) {
  const done = Promise.all(filters.map((f) => qc.invalidateQueries(f)));
  return onlineManager.isOnline() ? done : undefined;
}

/** Data is requested only when the server serves the feature or a demo runtime renders fixtures. */
export const canQuery = (a: Availability) => a === "live" || a === "demo";

// Every work-lane read below retries by the shared read rule (`useReadRetry`); side
// effects are never retried (`retry: false`) and reconcile an unknown outcome instead.
// Each read returns its key with the result, so a Try again held in place (`useRetryInPlace`)
// belongs to this session's read.

/** A list read as it is cached: its items, and whether the server holds more than it carries. */
interface Listed<T> {
  items: T[];
  more: boolean;
}

const listed = <T>(parse: (raw: unknown) => T[], raw: unknown): Listed<T> => ({ items: parse(raw), more: listHasMore(raw) });

/** A list read as screens use it: `data` is the items, and `more` says the list is cut off. */
function withMore<Q extends { data: Listed<unknown> | undefined }, K extends readonly unknown[]>(
  query: Q,
  queryKey: K,
): Omit<Q, "data"> & { data: NonNullable<Q["data"]>["items"] | undefined; more: boolean; queryKey: K } {
  return { ...query, data: query.data?.items, more: query.data?.more === true, queryKey };
}

/** How often a list of requests or tasks open on screen is read again while the page is visible. */
export const APPROVALS_LIVE_RECHECK_MS = 30_000;

/**
 * The timed re-read of a list open on screen: only once a list was read, every
 * `APPROVALS_LIVE_RECHECK_MS`, or longer when the server asked for a longer wait. A hidden page
 * is not read on a timer (`refetchIntervalInBackground: false`); it is read again when it becomes
 * visible.
 */
function recheckOpenList(query: { state: { data: unknown; error: unknown } }): number | false {
  if (query.state.data === undefined) return false;
  const wait = query.state.error instanceof RpcError ? (query.state.error.retryAfterMs ?? 0) : 0;
  return Math.max(APPROVALS_LIVE_RECHECK_MS, wait);
}

/** The options of a `live` list read: on a timer while the page is visible, and when it is shown again. */
const LIVE_LIST = { refetchInterval: recheckOpenList, refetchIntervalInBackground: false, refetchOnWindowFocus: true } as const;

/**
 * The pending requests for this session. `live` is for a screen that lists them for a decision
 * (the Inbox, Home): the list is read again while the page is visible and when it becomes visible again,
 * so a request the server withdrew (its run cancelled, decided elsewhere) leaves and a new one
 * appears without a reload. Other readers keep the app's defaults.
 */
export function useApprovals(enabled: boolean, { live = false }: { live?: boolean } = {}) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.approvals(scope);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn,
    ...(live ? LIVE_LIST : {}),
    queryFn: async (ctx) => listed(parseApprovalList, await transport.request("exec.approval.list", {}, readRequest(ctx))),
  });
  return withMore(query, queryKey);
}

/**
 * This person's own requests that are no longer waiting: approved, denied or expired, as the
 * server says, newest outcome first. The host reads only the person's own approvals
 * (`scope=mine`), never the workspace's, so a decider never sees another person's outcome or
 * decision reason here. Read only while a screen shows it.
 */
export function useDecidedApprovals(enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.decided(scope);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn,
    queryFn: async (ctx) => parseDecidedList(await transport.request("exec.approval.decided", {}, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

/**
 * Approve once or deny. Never optimistic and never retried: the caller shows a
 * pending state until the server answers, and the list is refetched on every
 * outcome so an unknown result is reconciled against server state.
 * `always` (standing grants) and unknown-outcome overrides are never sent.
 */
export function useDecision() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const scope = useWorkScope();
  // The scope the decision is sent in: a refusal over an earlier attempt is remembered there.
  const holdKey = useApproveHoldKey();
  return useMutation({
    mutationKey: workKeys.decide(scope),
    retry: false,
    // Send now or fail now: a paused mutation would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: async (d: Decision): Promise<SideEffectOutcome> => {
      const outcome = await sendAttempt(
        qc,
        transport,
        scope,
        "decide",
        d.id,
        d,
        async (): Promise<SideEffectOutcome> => {
          // One key per confirmed decision: a host sends it again only when it resends this same
          // request after a refreshed sign-in, never for a later decision on the same request.
          // Addressed by the row id when there is one; the external id only when none is known.
          const sent = {
            id: isApprovalId(d.rowId) ? d.rowId : d.id,
            commandHash: d.commandHash,
            ...(d.approvalType ? { approvalType: d.approvalType } : {}),
            idempotencyKey: decisionKey(),
          };
          const res =
            d.kind === "approve"
              ? await transport.request("exec.approval.approve", { ...sent, ...(d.reason ? { reason: d.reason } : {}) })
              : await transport.request("exec.approval.deny", { ...sent, reason: d.reason });
          return isResolved(res) ? { kind: "confirmed" } : { kind: "unknown" };
        },
        () => reconcile(qc, { queryKey: workKeys.approvals(scope) }),
      );
      // An earlier approval may already have run: this app never approves the request again.
      if (d.kind === "approve" && outcome.kind === "prior-unknown") holdApprove(holdKey, d.id);
      return outcome;
    },
  });
}

/** The person's own tasks. `live` reads the list again the way `useApprovals` does, for a screen that shows it as current (Home). */
export function useNativeTasks(enabled: boolean, { live = false }: { live?: boolean } = {}) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.native(scope);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn,
    ...(live ? LIVE_LIST : {}),
    queryFn: async (ctx) => listed(parseNativeTaskList, await transport.request("native_task.list", { limit: 100 }, readRequest(ctx))),
  });
  return withMore(query, queryKey);
}

export function useNativeTask(taskId: string, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.nativeOne(scope, taskId);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn && taskId !== "",
    queryFn: async (ctx) => parseNativeTaskOne(await transport.request("native_task.get", { taskId }, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

/**
 * Classify the task the stop method returns. Only an explicit stopped state confirms
 * the stop; a task that completed or failed on its own is reported as such.
 */
export function stopOutcome(res: unknown): StopOutcome {
  const after = parseNativeTask(res);
  if (after?.state === "stopped") return { kind: "confirmed" };
  if (after?.state === "completed" || after?.state === "failed") return { kind: "finished", state: after.state };
  return { kind: "unknown" };
}

/** Stop a task. Same non-optimistic, send-now-or-fail rules as decisions. */
export function useStopTask() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const scope = useWorkScope();
  return useMutation({
    mutationKey: workKeys.stop(scope),
    retry: false,
    networkMode: "always",
    mutationFn: async (request: StopRequest): Promise<StopOutcome> => {
      const id = attemptKey(scope, "stop", request.taskId);
      const kept = unconfirmedStops.get(qc)?.get(id);
      const idempotencyKey = kept ?? decisionKey();
      const outcome = await sendAttempt<StopOutcome>(
        qc,
        transport,
        scope,
        "stop",
        request.taskId,
        request,
        async () => stopOutcome(await transport.request("native_task.stop", { taskId: request.taskId, idempotencyKey })),
        () => reconcile(qc, { queryKey: workKeys.nativeOne(scope, request.taskId) }, { queryKey: workKeys.native(scope), exact: true }),
      );
      settleStopKey(qc, id, idempotencyKey, kept !== undefined, outcome.kind);
      return outcome;
    },
  });
}

export function useTeams(enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.teams(scope);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn,
    queryFn: async (ctx) => parseTeamList(await transport.request("teams.list", {}, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

export function useTeamTasks(teamId: string | undefined, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.teamTasks(scope, teamId ?? "");
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn && !!teamId,
    queryFn: async (ctx) => listed(parseTeamTaskList, await transport.request("teams.tasks.list", { teamId }, readRequest(ctx))),
  });
  return withMore(query, queryKey);
}

export function useTeamTask(teamId: string, taskId: string, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.teamTask(scope, teamId, taskId);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn && teamId !== "" && taskId !== "",
    queryFn: async (ctx) => parseTeamTaskOne(await transport.request("teams.tasks.get", { teamId, taskId }, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

/** One review of a team task as the person confirmed it. `text` is the comment to approve or the reason to reject. */
export interface TeamReview {
  teamId: string;
  taskId: string;
  decision: TeamReviewKind;
  text?: string;
}

/**
 * Approve or reject a team task in review. Never optimistic and never retried: the screen shows a
 * pending state until the server answers. Every outcome re-reads the task and its team's list, so
 * an unknown outcome is reconciled against the task as the server shows it, and a new decision
 * needs a new confirmation and a new key.
 */
export function useReviewTeamTask() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const scope = useWorkScope();
  return useMutation({
    mutationKey: workKeys.review(scope),
    retry: false,
    // Send now or fail now: a paused mutation would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: (r: TeamReview): Promise<ReviewOutcome> =>
      sendAttempt<ReviewOutcome, ReviewOutcome>(
        qc,
        transport,
        scope,
        "review",
        r.taskId,
        r,
        async (): Promise<ReviewOutcome> => {
          const sent = { teamId: r.teamId, taskId: r.taskId, idempotencyKey: decisionKey() };
          const res =
            r.decision === "approve"
              ? await transport.request<{ reviewed?: unknown; task?: unknown }>("teams.tasks.approve", {
                  ...sent,
                  ...(r.text ? { comment: r.text } : {}),
                })
              : await transport.request<{ reviewed?: unknown; task?: unknown }>("teams.tasks.reject", {
                  ...sent,
                  ...(r.text ? { reason: r.text } : {}),
                });
          return res?.reviewed === true ? { kind: "confirmed", task: parseTeamTask(res.task) } : { kind: "unknown" };
        },
        // The list's key begins the task's own key, so both are read again.
        () => reconcile(qc, { queryKey: workKeys.teamTasks(scope, r.teamId) }),
        (err, connection) => reviewOutcome(err, connection, r.teamId),
      ),
  });
}

/** How many steps of one run are read: the first ones, in the order the server recorded them. */
export const RUN_TIMELINE_LIMIT = 200;

/**
 * Timeline of one run. Requested by run id only: a task's session key names the
 * conversation it started from, which would mix in every other run there. `more` says the
 * run has steps past the first `RUN_TIMELINE_LIMIT`.
 */
export function useRunTimeline(runId: string | undefined, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.timeline(scope, runId ?? "");
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn && !!runId,
    queryFn: async (ctx) => {
      const raw = await transport.request("run.timeline.get", { runId, limit: RUN_TIMELINE_LIMIT }, readRequest(ctx));
      return { items: parseTimeline(raw), more: parseTimelineMore(raw), traceId: parseTimelineTraceId(raw) };
    },
  });
  return { ...query, queryKey };
}

/**
 * The open interaction cases this person may act on: the questions and approvals agents asked,
 * pending only, a takeover never. Read again while the Inbox is visible, like the approvals list,
 * so a case decided elsewhere leaves and a new one appears without a reload.
 */
export function useInteractionCases(enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.interactions(scope);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn,
    refetchInterval: recheckOpenList,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    queryFn: async (ctx) => parseCaseList(await transport.request("interaction.list", {}, readRequest(ctx))),
  });
  return withMore(query, queryKey);
}

/** One case as the server shows it now, read while its detail is open. */
export function useInteractionCase(caseId: string, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  const signedIn = useSignedIn();
  const queryKey = workKeys.interaction(scope, caseId);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: enabled && signedIn && caseId !== "",
    queryFn: async (ctx) => parseCaseOne(await transport.request("interaction.get", { caseId }, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

/**
 * One case decision as the person confirmed it. `actionHash` is the reviewed case's, so the
 * server refuses the decision when the action changed since. `response` is the answer to a
 * question, sent only to respond.
 */
export type CaseDecision =
  | { caseId: string; decision: "approve" | "deny"; actionHash: string }
  | { caseId: string; decision: "respond"; actionHash: string; response: string };

/**
 * Decide one case. Never optimistic and never retried: the screen shows a pending state until
 * the server answers. Every outcome re-reads the case and the list, so an unknown outcome (no
 * answer, a server failure, a reused key) is reconciled against the case as the server shows it,
 * and a new decision needs a new confirmation and a new key.
 */
export function useResolveCase() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const scope = useWorkScope();
  return useMutation({
    mutationKey: workKeys.resolve(scope),
    retry: false,
    // Send now or fail now: a paused mutation would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: (d: CaseDecision): Promise<CaseOutcome> =>
      sendAttempt<CaseOutcome, CaseOutcome>(
        qc,
        transport,
        scope,
        "resolve",
        d.caseId,
        d,
        async (): Promise<CaseOutcome> => {
          const res = await transport.request<{ resolved?: unknown; case?: unknown }>("interaction.resolve", {
            caseId: d.caseId,
            decision: d.decision,
            expectedActionHash: d.actionHash,
            ...(d.decision === "respond" ? { response: d.response } : {}),
            // One key per confirmed decision: never reused for a later decision on the same case.
            idempotencyKey: decisionKey(),
          });
          const now: InteractionCase | null = parseCase(res?.case);
          return res?.resolved === true ? { kind: "confirmed", case: now } : { kind: "unknown" };
        },
        () => reconcile(qc, { queryKey: workKeys.interactions(scope), exact: true }, { queryKey: workKeys.interaction(scope, d.caseId) }),
        caseOutcome,
      ),
  });
}
