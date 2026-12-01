import type { Availability } from "@dewee/core";
import { onlineManager, type QueryClient, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useRuntime } from "../../runtime";
import { useSession } from "../../shell/session";
import { classifyError, type SideEffectOutcome } from "./outcome";
import { isResolved, type NativeState, parseApprovalList, parseNativeTask, parseNativeTaskList, parseNativeTaskOne } from "./parse";
import { parseTeamList, parseTeamTaskList, parseTeamTaskOne, parseTimeline } from "./parse-team";

/** Whose work-lane data a key holds: the signed-in workspace and principal, or null when unknown. */
export interface WorkScope {
  ws: string | null;
  principal: string | null;
}

const WORK = "work";
const base = (s: WorkScope) => [s.ws, s.principal, WORK] as const;

/**
 * Every work-lane key starts with the workspace and principal, like the other lanes'
 * workspace-first keys, so a workspace or account switch never reads the previous
 * session's approvals, tasks or side-effect outcomes.
 */
export const workKeys = {
  approvals: (s: WorkScope) => [...base(s), "approvals"] as const,
  native: (s: WorkScope) => [...base(s), "native"] as const,
  nativeOne: (s: WorkScope, id: string) => [...base(s), "native", id] as const,
  teams: (s: WorkScope) => [...base(s), "teams"] as const,
  teamTasks: (s: WorkScope, teamId: string) => [...base(s), "team-tasks", teamId] as const,
  teamTask: (s: WorkScope, teamId: string, taskId: string) => [...base(s), "team-tasks", teamId, taskId] as const,
  timeline: (s: WorkScope, runId: string) => [...base(s), "timeline", runId] as const,
  decide: (s: WorkScope) => [...base(s), "decide"] as const,
  stop: (s: WorkScope) => [...base(s), "stop"] as const,
};

const fromOtherScope = (key: readonly unknown[] | undefined, s: WorkScope) =>
  key?.[2] === WORK && (key[0] !== s.ws || key[1] !== s.principal);

/**
 * Drop work-lane data that belongs to another session: cached reads, and answered
 * side effects with their reasons. A side effect still in flight is left to finish;
 * its key keeps it out of the new session's pending and outcome state.
 */
export function clearOtherWorkScopes(qc: QueryClient, s: WorkScope) {
  const predicate = (q: { queryKey: readonly unknown[] }) => fromOtherScope(q.queryKey, s);
  void qc.cancelQueries({ predicate });
  qc.removeQueries({ predicate });
  const mutations = qc.getMutationCache();
  for (const m of mutations.findAll({ predicate: (m) => fromOtherScope(m.options.mutationKey, s) })) {
    if (m.state.status !== "pending") mutations.remove(m);
  }
}

/** The current session's scope. Clears other sessions' work-lane data whenever it changes. */
export function useWorkScope(): WorkScope {
  const ws = useSession((s) => s.workspace?.id ?? null);
  const principal = useSession((s) => s.user?.id ?? null);
  const scope = useMemo(() => ({ ws, principal }), [ws, principal]);
  const qc = useQueryClient();
  useEffect(() => clearOtherWorkScopes(qc, scope), [qc, scope]);
  return scope;
}

export type Decision = { id: string; kind: "approve"; reason?: string } | { id: string; kind: "deny"; reason: string };

export interface StopRequest {
  taskId: string;
  reason: string;
}

/** A stop answer adds one case: the task had already ended by itself. */
export type StopOutcome = SideEffectOutcome | { kind: "finished"; state: Extract<NativeState, "completed" | "failed"> };

const decisionId = (v: unknown) => (v as Decision | undefined)?.id;
const stopId = (v: unknown) => (v as StopRequest | undefined)?.taskId;

/**
 * Ids with a side effect still waiting for the server. Survives the dialog closing,
 * so a second decision or stop for the same item cannot be sent meanwhile.
 */
function usePendingIds(mutationKey: readonly unknown[], pick: (vars: unknown) => string | undefined): Set<string> {
  const ids = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (m) => pick(m.state.variables),
  });
  return new Set(ids.filter((id): id is string => typeof id === "string"));
}

export const usePendingDecisions = () => usePendingIds(workKeys.decide(useWorkScope()), decisionId);
export const usePendingStops = () => usePendingIds(workKeys.stop(useWorkScope()), stopId);

export interface Settled<V, O> {
  variables: V;
  outcome: O;
  /** When the request was sent, to tell a later attempt from an earlier one. */
  at: number;
}

/**
 * The latest answered side effect for one item, from any dialog instance, so a
 * dialog closed while its request was in flight shows the answer when reopened.
 */
function useLastSettled<V, O>(mutationKey: readonly unknown[], pick: (vars: unknown) => string | undefined, id: string) {
  const all = useMutationState({
    filters: { mutationKey, status: "success" },
    select: (m) => ({
      id: pick(m.state.variables),
      variables: m.state.variables as V,
      outcome: m.state.data as O,
      at: m.state.submittedAt,
    }),
  });
  let last: Settled<V, O> | undefined;
  for (const m of all) if (m.id === id && (!last || m.at >= last.at)) last = m;
  return last;
}

export const useLastDecision = (id: string) => useLastSettled<Decision, SideEffectOutcome>(workKeys.decide(useWorkScope()), decisionId, id);
export const useLastStop = (taskId: string) => useLastSettled<StopRequest, StopOutcome>(workKeys.stop(useWorkScope()), stopId, taskId);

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

export function useApprovals(enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.approvals(scope),
    enabled,
    queryFn: async () => parseApprovalList(await transport.request("exec.approval.list", {})),
  });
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
  return useMutation({
    mutationKey: workKeys.decide(scope),
    retry: false,
    // Send now or fail now: a paused mutation would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: async (d: Decision): Promise<SideEffectOutcome> => {
      try {
        const res =
          d.kind === "approve"
            ? await transport.request("exec.approval.approve", { id: d.id, always: false, ...(d.reason ? { reason: d.reason } : {}) })
            : await transport.request("exec.approval.deny", { id: d.id, reason: d.reason });
        return isResolved(res) ? { kind: "confirmed" } : { kind: "unknown" };
      } catch (err) {
        return classifyError(err);
      }
    },
    onSettled: () => reconcile(qc, { queryKey: workKeys.approvals(scope) }),
  });
}

export function useNativeTasks(enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.native(scope),
    enabled,
    queryFn: async () => parseNativeTaskList(await transport.request("native_task.list", { limit: 100 })),
  });
}

export function useNativeTask(taskId: string, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.nativeOne(scope, taskId),
    enabled: enabled && taskId !== "",
    queryFn: async () => parseNativeTaskOne(await transport.request("native_task.get", { taskId })),
  });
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
    mutationFn: async ({ taskId, reason }: StopRequest): Promise<StopOutcome> => {
      try {
        return stopOutcome(await transport.request("native_task.stop", { taskId, reason }));
      } catch (err) {
        return classifyError(err);
      }
    },
    onSettled: (_data, _err, { taskId }) =>
      reconcile(qc, { queryKey: workKeys.nativeOne(scope, taskId) }, { queryKey: workKeys.native(scope), exact: true }),
  });
}

export function useTeams(enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.teams(scope),
    enabled,
    queryFn: async () => parseTeamList(await transport.request("teams.list", {})),
  });
}

export function useTeamTasks(teamId: string | undefined, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.teamTasks(scope, teamId ?? ""),
    enabled: enabled && !!teamId,
    queryFn: async () => parseTeamTaskList(await transport.request("teams.tasks.list", { teamId })),
  });
}

export function useTeamTask(teamId: string, taskId: string, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.teamTask(scope, teamId, taskId),
    enabled: enabled && teamId !== "" && taskId !== "",
    queryFn: async () => parseTeamTaskOne(await transport.request("teams.tasks.get", { teamId, taskId })),
  });
}

/**
 * Timeline of one run. Requested by run id only: a task's session key names the
 * conversation it started from, which would mix in every other run there.
 */
export function useRunTimeline(runId: string | undefined, enabled: boolean) {
  const { transport } = useRuntime();
  const scope = useWorkScope();
  return useQuery({
    queryKey: workKeys.timeline(scope, runId ?? ""),
    enabled: enabled && !!runId,
    queryFn: async () => parseTimeline(await transport.request("run.timeline.get", { runId, limit: 200 })),
  });
}
