import { type DevboxList, type DevboxTask, parseDevboxList, parseDevboxTasks, RpcError } from "@dewee/core";
import { type QueryKey, type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { HELD_RECHECK_MS, recheckWhileHeld, useWithdrawal, withdraws } from "../../shared/held-read";
import { UnreadableReplyError } from "../../shared/read-failure";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useRetryInPlace } from "../../shared/retry-action";
import { useSession } from "../../shell/session";

/** Coming back to the page within this time of the last answer asks nothing. */
export const SHOWN_GAP_MS = 5_000;
/** How often the list is read while a box that was woken here is starting. */
export const FOLLOW_MS = 5_000;

/** Every few seconds instead of once a minute, but never sooner than the server asked for. */
function followWhileHeld(query: Parameters<typeof recheckWhileHeld>[0]): number | false {
  const usual = recheckWhileHeld(query);
  return usual === HELD_RECHECK_MS ? FOLLOW_MS : usual;
}

/**
 * Showing the page again reads it again, unless the last answer or failure is only moments old
 * (switching quickly between windows) or the server asked for a wait that is not over.
 */
function rereadWhenShown({ state }: { state: { error: Error | null; errorUpdatedAt: number; dataUpdatedAt: number } }): boolean {
  const wait = state.error instanceof RpcError ? (state.error.retryAfterMs ?? 0) : 0;
  return Date.now() >= Math.max(state.dataUpdatedAt + SHOWN_GAP_MS, state.errorUpdatedAt + Math.max(SHOWN_GAP_MS, wait));
}

/**
 * How both DevBox reads stay current: once a minute while something is shown and the page is
 * visible, later when the server asks for a longer wait, and again when the page is shown. An open
 * page therefore asks about two of the 120 requests a minute the server allows. Nothing is kept
 * once the page closes, and a read is tried even while the browser reports no network.
 */
const CURRENT = {
  gcTime: 0,
  refetchInterval: recheckWhileHeld,
  refetchOnWindowFocus: rereadWhenShown,
  networkMode: "always",
} as const;

/** The workspace and account every DevBox read belongs to: a change starts from nothing. */
export function useDevboxOwner(): string[] {
  const workspace = useSession((s) => s.workspace?.id ?? "none");
  const person = useSession((s) => s.user?.id ?? "none");
  return [workspace, person];
}

/** Where the DevBox reads are kept. */
export function useDevboxKeys() {
  const owner = useDevboxOwner();
  return { list: [...owner, "devboxes.list"], tasks: (devboxId: string) => [...owner, "devboxes.tasks", devboxId] };
}

/** A read as the screen shows it: what may stay on screen, and the failure to explain, if any. */
function useShown<T>(query: UseQueryResult<T, Error>, queryKey: QueryKey) {
  const failure = useWithdrawal(query, queryKey);
  const retry = useRetryInPlace({ ...query, queryKey });
  const data = query.isError && withdraws(failure) ? undefined : query.data;
  return {
    data,
    /** When `data` was read. */
    readAt: new Date(query.dataUpdatedAt),
    /** Nothing can be shown but the failure. */
    failed: data === undefined && retry.failed,
    /** A refresh failed for a passing reason: what was read stays, marked. */
    stale: data !== undefined && retry.failed,
    error: retry.error,
    busy: retry.busy,
    retry: retry.retry,
  };
}

/**
 * The DevBoxes this person may read in the current workspace. Reading never wakes one. `often`
 * reads them every few seconds, while the page is visible.
 */
export function useDevboxes({ often }: { often: boolean }) {
  const { transport } = useRuntime();
  const queryKey = useDevboxKeys().list;
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    ...CURRENT,
    ...(often ? { refetchInterval: followWhileHeld } : {}),
    queryFn: async ({ signal }): Promise<DevboxList> => {
      const list = parseDevboxList(await transport.request("devboxes.list", {}, readRequest({ signal, queryKey })));
      if (!list) throw new UnreadableReplyError("devboxes.list");
      return list;
    },
  });
  return useShown(query, queryKey);
}

/** The recent tasks of one DevBox, newest first. */
export function useDevboxTasks(devboxId: string) {
  const { transport } = useRuntime();
  const queryKey = useDevboxKeys().tasks(devboxId);
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    ...CURRENT,
    queryFn: async ({ signal }): Promise<DevboxTask[]> => {
      const tasks = parseDevboxTasks(await transport.request("devboxes.tasks", { devboxId }, readRequest({ signal, queryKey })));
      if (!tasks) throw new UnreadableReplyError("devboxes.tasks");
      return tasks;
    },
  });
  return useShown(query, queryKey);
}
