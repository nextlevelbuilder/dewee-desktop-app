import type { Availability } from "@dewee/core";
import { onlineManager, type QueryClient, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { classifyError, type SideEffectOutcome } from "./outcome";
import { isResolved, type NativeState, parseApprovalList, parseNativeTask, parseNativeTaskList, parseNativeTaskOne } from "./parse";
import { parseTeamList, parseTeamTaskList, parseTeamTaskOne, parseTimeline } from "./parse-team";

export const workKeys = {
  approvals: ["work", "approvals"] as const,
  native: ["work", "native"] as const,
  nativeOne: (id: string) => ["work", "native", id] as const,
  teams: ["work", "teams"] as const,
  teamTasks: (teamId: string) => ["work", "team-tasks", teamId] as const,
  teamTask: (teamId: string, taskId: string) => ["work", "team-tasks", teamId, taskId] as const,
  timeline: (runId: string) => ["work", "timeline", runId] as const,
  decide: ["work", "decide"] as const,
  stop: ["work", "stop"] as const,
};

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
function usePendingIds(mutationKey: readonly string[], pick: (vars: unknown) => string | undefined): Set<string> {
  const ids = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (m) => pick(m.state.variables),
  });
  return new Set(ids.filter((id): id is string => typeof id === "string"));
}

export const usePendingDecisions = () => usePendingIds(workKeys.decide, decisionId);
export const usePendingStops = () => usePendingIds(workKeys.stop, stopId);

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
function useLastSettled<V, O>(mutationKey: readonly string[], pick: (vars: unknown) => string | undefined, id: string) {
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

export const useLastDecision = (id: string) => useLastSettled<Decision, SideEffectOutcome>(workKeys.decide, decisionId, id);
export const useLastStop = (taskId: string) => useLastSettled<StopRequest, StopOutcome>(workKeys.stop, stopId, taskId);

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
  return useQuery({
    queryKey: workKeys.approvals,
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
  return useMutation({
    mutationKey: workKeys.decide,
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
    onSettled: () => reconcile(qc, { queryKey: workKeys.approvals }),
  });
}

export function useNativeTasks(enabled: boolean) {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: workKeys.native,
    enabled,
    queryFn: async () => parseNativeTaskList(await transport.request("native_task.list", { limit: 100 })),
  });
}

export function useNativeTask(taskId: string, enabled: boolean) {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: workKeys.nativeOne(taskId),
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
  return useMutation({
    mutationKey: workKeys.stop,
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
      reconcile(qc, { queryKey: workKeys.nativeOne(taskId) }, { queryKey: workKeys.native, exact: true }),
  });
}

export function useTeams(enabled: boolean) {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: workKeys.teams,
    enabled,
    queryFn: async () => parseTeamList(await transport.request("teams.list", {})),
  });
}

export function useTeamTasks(teamId: string | undefined, enabled: boolean) {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: workKeys.teamTasks(teamId ?? ""),
    enabled: enabled && !!teamId,
    queryFn: async () => parseTeamTaskList(await transport.request("teams.tasks.list", { teamId })),
  });
}

export function useTeamTask(teamId: string, taskId: string, enabled: boolean) {
  const { transport } = useRuntime();
  return useQuery({
    queryKey: workKeys.teamTask(teamId, taskId),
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
  return useQuery({
    queryKey: workKeys.timeline(runId ?? ""),
    enabled: enabled && !!runId,
    queryFn: async () => parseTimeline(await transport.request("run.timeline.get", { runId, limit: 200 })),
  });
}
