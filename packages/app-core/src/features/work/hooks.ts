import type { Availability } from "@dewee/core";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { classifyError, type SideEffectOutcome } from "./outcome";
import { isResolved, parseApprovalList, parseNativeTask, parseNativeTaskList, parseNativeTaskOne } from "./parse";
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

export const usePendingDecisions = () => usePendingIds(workKeys.decide, (v) => (v as Decision | undefined)?.id);
export const usePendingStops = () => usePendingIds(workKeys.stop, (v) => (v as { taskId?: string } | undefined)?.taskId);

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

export type Decision = { id: string; kind: "approve"; reason?: string } | { id: string; kind: "deny"; reason: string };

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
    onSettled: () => qc.invalidateQueries({ queryKey: workKeys.approvals }),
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

/** Stop a task the caller started. Same non-optimistic rules as decisions. */
export function useStopTask() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  return useMutation({
    mutationKey: workKeys.stop,
    retry: false,
    mutationFn: async ({ taskId, reason }: { taskId: string; reason: string }): Promise<SideEffectOutcome> => {
      try {
        const res = await transport.request("native_task.stop", { taskId, reason });
        // Confirmed only when the server reports the task is no longer running.
        const after = parseNativeTask(res);
        return after && after.state !== "running" ? { kind: "confirmed" } : { kind: "unknown" };
      } catch (err) {
        return classifyError(err);
      }
    },
    onSettled: (_data, _err, { taskId }) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: workKeys.nativeOne(taskId) }),
        qc.invalidateQueries({ queryKey: workKeys.native, exact: true }),
      ]),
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
