import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { recheckWhileHeld, useWithdrawal } from "../../shared/held-read";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { parseTraceDetail, type TraceDetail } from "./trace";

/**
 * One trace behind an Audit log row. The key starts with the workspace id, so a workspace switch
 * never shows the previous workspace's trace, and carries the id in lower case, as the server
 * reads it.
 *
 * The trace is held as the activity feed is: read again while open (every minute, longer when the
 * server asks for a longer wait, and when the page becomes visible again; the focus manager
 * follows `visibilitychange` only), not kept once closed (`gcTime: 0`) and asked even while the
 * browser reports no network (`networkMode: "always"`), so an offline read fails with a retry
 * instead of waiting without a word. A refusal, `not_found` (a trace that is gone or no longer
 * this person's), the group switched off or an unreadable reply withdraws it, also from memory,
 * so no later passing failure can show it again; a passing failure keeps it with a note.
 */
export function useTrace(traceId: string) {
  const { transport } = useRuntime();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const queryKey = [ws, "activity.trace.get", traceId];
  const query = useQuery<TraceDetail>({
    queryKey,
    gcTime: 0,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: true,
    networkMode: "always",
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseTraceDetail(await transport.request("activity.trace.get", { traceId }, readRequest(ctx)), traceId),
  });
  const failure = useWithdrawal(query, queryKey);
  return { ...query, queryKey, failure };
}
