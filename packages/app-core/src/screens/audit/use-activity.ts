import { type InfiniteData, useInfiniteQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { useRuntime } from "../../runtime";
import { recheckWhileHeld, useWithdrawal, withdraws } from "../../shared/held-read";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { type ActivityPage, type ActivityRow, distinctRows, type OutcomeFilter, parseActivityPage, unreadSources } from "./activity";

interface ActivityView {
  rows: ActivityRow[];
  unreadSources: string[];
}

function view(data: InfiniteData<ActivityPage>): ActivityView {
  return { rows: distinctRows(data.pages), unreadSources: unreadSources(data.pages) };
}

/**
 * The workspace activity feed under one outcome filter, a page at a time. The key starts with the
 * workspace id, so a workspace switch never shows the previous workspace's rows, and carries the
 * filter, since the server's cursor belongs to one query.
 *
 * Further pages are read on request (`more.load`) while the server hands out a cursor. The server
 * pins the first page's time, so the pages of one read follow one another; a refresh reads every
 * loaded page again from a new first page. The feed is rechecked while open (every minute, longer
 * when the server asks for a longer wait, and when the page becomes visible again), is not kept
 * once closed, and is read even while the browser reports no network. A refusal, the group
 * switched off or a payload that cannot be read withdraws every page, also from memory; a passing
 * failure keeps the pages with a note, and a failed further page keeps the pages already read.
 */
export function useActivity(outcome: OutcomeFilter) {
  const { transport } = useRuntime();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const queryKey = [ws, "activity.list", outcome];
  const query = useInfiniteQuery({
    queryKey,
    ...useReadRetry(queryKey),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ActivityPage) => last.nextCursor,
    queryFn: async ({ pageParam, signal }): Promise<ActivityPage> => {
      const params = { ...(outcome === "all" ? {} : { outcome }), ...(pageParam ? { cursor: pageParam } : {}) };
      return parseActivityPage(await transport.request("activity.list", params, readRequest({ signal, queryKey })));
    },
    select: view,
    gcTime: 0,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: true,
    networkMode: "always",
  });
  const failure = useWithdrawal(query, queryKey);
  const { fetchNextPage } = query;
  // The cursor pins the read, so a further page is never followed by a re-read of earlier ones.
  const loadMore = useCallback(async () => {
    await fetchNextPage();
  }, [fetchNextPage]);
  return {
    ...query,
    queryKey,
    failure,
    /** A refresh of the whole feed failed for a passing reason, once settled: what was read stays, marked. */
    stale: query.isRefetchError && query.fetchStatus === "idle" && query.data !== undefined && !query.isFetchNextPageError,
    more: query.hasNextPage
      ? { loading: query.isFetchingNextPage, failed: query.isFetchNextPageError && !withdraws(failure), load: loadMore }
      : undefined,
  };
}
