import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useLocale, useRuntime, useT } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { conversationTitle, type TitleCopy } from "./conversation-title";
import { convMessages } from "./messages";
import { parseAgents, parseSessionsPage, type SessionsPage, type WireAgent, type WireSession } from "./parse";
import { useConversationScope } from "./scope";
import type { AgentSummary, SessionSummary } from "./types";

/**
 * Agents the signed-in user can talk to (`agents.list`), parsed at the boundary. Missing
 * names get a localized neutral label at read time, so ids never appear as names and a
 * language switch never leaves stale labels in the cache.
 */
export function useAgents(enabled = true) {
  const { transport } = useRuntime();
  const scope = useConversationScope();
  const t = useT(convMessages);
  const fallback = t("agentFallback");
  const select = useCallback((list: WireAgent[]): AgentSummary[] => list.map((a) => ({ id: a.id, name: a.name ?? fallback })), [fallback]);
  const queryKey = ["conversation", scope, "agents.list"];
  const query = useQuery({
    enabled,
    queryKey,
    queryFn: async (ctx) => parseAgents(await transport.request("agents.list", undefined, readRequest(ctx))),
    select,
    staleTime: 60_000,
    ...useReadRetry(queryKey),
    networkMode: "always",
  });
  // The key goes with the result so a Try again held in place belongs to this read.
  return { ...query, queryKey };
}

/**
 * The user's agent conversations (`sessions.list`), a page at a time. Further pages are read
 * on request (`more.load`) while the transport hands out a cursor, and are cached under the
 * account and workspace like the first. A conversation on two pages (the list moved between
 * reads) is shown once, where it was first listed.
 *
 * The list's status, error and Try again describe the first page only: a failed further page
 * leaves the list shown and is retried on its own (`more`).
 *
 * `rereadOnShow` reads the list again when the page becomes visible again, for a screen left open
 * for hours (Home).
 */
export function useSessions(enabled = true, { rereadOnShow = false }: { rereadOnShow?: boolean } = {}) {
  const { transport } = useRuntime();
  const scope = useConversationScope();
  const t = useT(convMessages);
  const locale = useLocale();
  // Agent names come from the same cached `agents.list` the sidebar reads; until it answers,
  // rows are named without the agent and fill in when it does.
  const agents = useAgents().data;
  const select = useCallback(
    (data: InfiniteData<SessionsPage>): SessionSummary[] => {
      const nameOf = new Map((agents ?? []).map((a) => [a.id, a.name]));
      const copy: TitleCopy = {
        withAgent: (agent, when) => t("titleWithAgent", { agent, when }),
        agentOnly: (agent) => t("titleAgentOnly", { agent }),
        fresh: t("titleNew"),
      };
      const seen = new Set<string>();
      const out: SessionSummary[] = [];
      for (const s of data.pages.flatMap((p): WireSession[] => p.sessions)) {
        if (seen.has(s.key)) continue;
        seen.add(s.key);
        const agentName = s.agentId ? nameOf.get(s.agentId) : undefined;
        out.push({ ...s, title: conversationTitle({ title: s.title, agentName, updatedAt: s.updatedAt }, copy, locale) });
      }
      return out;
    },
    [agents, t, locale],
  );
  const queryKey = ["conversation", scope, "sessions.list"];
  const query = useInfiniteQuery({
    queryKey,
    queryFn: async (ctx) =>
      parseSessionsPage(await transport.request("sessions.list", ctx.pageParam ? { cursor: ctx.pageParam } : undefined, readRequest(ctx))),
    initialPageParam: "",
    getNextPageParam: (last: SessionsPage) => last.nextCursor,
    select,
    enabled,
    ...(rereadOnShow ? { refetchOnWindowFocus: true } : {}),
    ...useReadRetry(queryKey),
    networkMode: "always",
  });
  const moreFailed = query.isFetchNextPageError;
  const { fetchNextPage, refetch } = query;
  const queryClient = useQueryClient();
  const [rereading, setRereading] = useState(false);
  const keyNow = useRef(queryKey);
  keyNow.current = queryKey;
  // Pages are read by offset, so a list that changed between reads shifts under them. A next
  // page repeating a conversation already listed shows it moved: every loaded page is read
  // again from the top, so a conversation moved up is not left out. (One removed between reads
  // can still be skipped until the list is next read in full.)
  const loadMore = useCallback(async () => {
    const key = keyNow.current;
    // A failed page added nothing: the loaded pages are not read again, so its notice stays.
    if ((await fetchNextPage()).isError) return;
    // A switch to another account or workspace meanwhile cancels this read (its signal is
    // consumed), so its answer never lands in the list read here.
    const data = queryClient.getQueryData<InfiniteData<SessionsPage>>(key);
    const last = data?.pages.at(-1);
    if (!data || !last || data.pages.length < 2) return;
    const earlier = new Set(data.pages.slice(0, -1).flatMap((p) => p.sessions.map((s) => s.key)));
    if (!last.sessions.some((s) => earlier.has(s.key))) return;
    // Counted as loading: a next page read meanwhile (Show more, or the search for a linked
    // conversation) would cancel this read and leave the list as it was.
    setRereading(true);
    try {
      await refetch();
    } finally {
      setRereading(false);
    }
  }, [fetchNextPage, refetch, queryClient]);
  return {
    ...query,
    status: moreFailed ? ("success" as const) : query.status,
    isError: query.isError && !moreFailed,
    error: moreFailed ? null : query.error,
    queryKey,
    more: query.hasNextPage
      ? { loading: query.isFetchingNextPage || rereading, failed: moreFailed, error: moreFailed ? query.error : undefined, load: loadMore }
      : undefined,
  };
}
