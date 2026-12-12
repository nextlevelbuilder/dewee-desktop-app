import { KNOWLEDGE_SEARCH_LIMIT_MAX, RpcError } from "@dewee/core";
import { type InfiniteData, type Query, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { HELD_RECHECK_MS, recheckWhileHeld, useWithdrawal, withdraws } from "../../shared/held-read";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import {
  type DocumentFilter,
  type DocumentPage,
  type KnowledgeDocument,
  parseDocumentDetail,
  parseDocumentPage,
  parseSearchResults,
  type SearchFound,
} from "./documents";

/**
 * The Knowledge screen's reads. Keys start with the workspace id, so a workspace switch never
 * shows the previous workspace's documents; the list key carries its filter, since the server's
 * cursor belongs to one filter and page size. Payloads are mapped from `unknown` here.
 *
 * Both reads are rechecked while open (every `KNOWLEDGE_RECHECK_MS` and when the page becomes
 * visible again; the focus manager follows `visibilitychange` only), are not kept once closed (`gcTime: 0`), and are asked even while the browser reports
 * no network (`networkMode: "always"`), so an offline read fails with a retry instead of waiting
 * without a word. A failure that withdraws what was read (`withdraws`) also removes it from the
 * query, so no later answer but a successful one can show it again.
 */
function useScope(): string {
  return useSession((s) => s.workspace?.id ?? "none");
}

/** How often an open list or document is read again, so a revoked one leaves the screen. */
export const KNOWLEDGE_RECHECK_MS = HELD_RECHECK_MS;

/** A failure that withdraws what was read (see `shared/held-read`). */
export { withdraws };

/** Each document once, where it was first listed: the list may move between page reads. */
function distinctDocuments(data: InfiniteData<DocumentPage>): KnowledgeDocument[] {
  const seen = new Set<string>();
  const out: KnowledgeDocument[] = [];
  for (const d of data.pages.flatMap((p) => p.documents)) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  return out;
}

/**
 * The documents this person may read under one filter, a page at a time. Further pages are read
 * on request (`more.load`) while the server hands out a cursor. The list's status, error and
 * stale note describe the whole list; a passing failure of a further page leaves the list shown
 * and is retried on its own (`more`), while a withdrawing one withdraws every page.
 */
export function useKnowledgeDocuments(filter: DocumentFilter) {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "knowledge.documents.list", filter];
  const query = useInfiniteQuery({
    queryKey,
    ...useReadRetry(queryKey),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: DocumentPage) => last.nextCursor,
    queryFn: async ({ pageParam, signal }): Promise<DocumentPage> => {
      const params = { ...(filter === "all" ? {} : { filter }), ...(pageParam ? { cursor: pageParam } : {}) };
      return parseDocumentPage(await transport.request("knowledge.documents.list", params, readRequest({ signal, queryKey })));
    },
    select: distinctDocuments,
    gcTime: 0,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: true,
    networkMode: "always",
  });
  const failure = useWithdrawal(query, queryKey);
  const moreFailed = query.isFetchNextPageError && !withdraws(failure);
  const { fetchNextPage, refetch } = query;
  const queryClient = useQueryClient();
  const [rereading, setRereading] = useState(false);
  const keyNow = useRef(queryKey);
  keyNow.current = queryKey;
  // Pages are read by offset, so a list that changed between reads shifts under them. A next
  // page repeating a document already listed shows it moved: every loaded page is read again
  // from the top, so a document moved up is not left out.
  const loadMore = useCallback(async () => {
    const key = keyNow.current;
    // A failed page added nothing: the loaded pages are not read again, so its notice stays.
    if ((await fetchNextPage()).isError) return;
    // A filter or workspace switch meanwhile reads under another key, so its pages are not looked at here.
    const data = queryClient.getQueryData<InfiniteData<DocumentPage>>(key);
    const last = data?.pages.at(-1);
    if (!data || !last || data.pages.length < 2) return;
    const earlier = new Set(data.pages.slice(0, -1).flatMap((p) => p.documents.map((d) => d.id)));
    if (!last.documents.some((d) => earlier.has(d.id))) return;
    // Counted as loading, so Show more is not pressed again while the pages are read.
    setRereading(true);
    try {
      await refetch();
    } finally {
      setRereading(false);
    }
  }, [fetchNextPage, refetch, queryClient]);
  return {
    ...query,
    queryKey,
    failure,
    /**
     * A refresh of the whole list failed for a passing reason: what was read stays, marked. Only
     * once the read has settled: while a recheck is in flight, an earlier failed further page
     * reads as a failed refresh.
     */
    stale: query.isRefetchError && query.fetchStatus === "idle" && query.data !== undefined && !query.isFetchNextPageError,
    more: query.hasNextPage ? { loading: query.isFetchingNextPage || rereading, failed: moreFailed, load: loadMore } : undefined,
  };
}

/**
 * One document with its text. It is read again while open, even after a passing failure that
 * left the text on screen, and its text is not kept once the detail closes (`gcTime: 0`), so a
 * document whose access was taken away is never shown again from memory.
 */
export function useKnowledgeDocument(documentId: string | undefined) {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "knowledge.documents.get", documentId];
  const query = useQuery<KnowledgeDocument>({
    queryKey,
    enabled: Boolean(documentId),
    gcTime: 0,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: true,
    networkMode: "always",
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseDocumentDetail(await transport.request("knowledge.documents.get", { documentId }, readRequest(ctx))),
  });
  const failure = useWithdrawal(query, queryKey);
  return { ...query, queryKey, failure };
}

/** How long typing pauses before a search is sent: each search spends the workspace's search budget. */
export const KNOWLEDGE_SEARCH_DEBOUNCE_MS = 400;

/** How many results a search asks for: the most the server returns for one search. */
export const KNOWLEDGE_SEARCH_LIMIT = KNOWLEDGE_SEARCH_LIMIT_MAX;

/**
 * Whether the page becoming visible again reads a search again: only while its results are on
 * screen (to notice revocation), and not before a rate limit's requested wait has passed. With
 * nothing held, a failed search is sent again only by a person's Try again.
 */
function refocusWhileHeld(query: Query<SearchFound>): boolean {
  if (query.state.data === undefined) return false;
  const error = query.state.error;
  const wait = error instanceof RpcError ? (error.retryAfterMs ?? 0) : 0;
  return Date.now() >= query.state.errorUpdatedAt + wait;
}

/**
 * The documents matching `text` (already trimmed, not empty, within the server's length), best
 * match first. The key carries the text, so what is shown is always the answer for the text in
 * the address: a newer search replaces the older one, whose request is cancelled through its
 * signal and whose late answer is never shown.
 *
 * Results obey revocation as the list does while they are on screen: rechecked every
 * `KNOWLEDGE_RECHECK_MS` (longer when the server asked for a longer wait) and when the page
 * becomes visible again, not kept once left (`gcTime: 0`), asked even while the browser reports
 * no network, and removed from memory by a failure that withdraws them. A search is a POST the
 * server does not mark idempotent, so a failed one is never sent again automatically: no retry
 * (`retry: false`), no read when the browser comes back online (`refetchOnReconnect: false`), and
 * no timed or on-focus read once nothing is held. A recheck is a new read of results still on
 * screen; a person's Try again sends exactly one.
 *
 * It asks for the server's most results (`KNOWLEDGE_SEARCH_LIMIT`); the server offers no further
 * page, so an answer of exactly that many may leave matches out. `enabled: false` (a search the
 * server would refuse) sends nothing.
 */
export function useKnowledgeSearch(text: string, enabled = true) {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "knowledge.documents.search", text];
  const query = useQuery<SearchFound>({
    queryKey,
    gcTime: 0,
    retry: false,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: refocusWhileHeld,
    refetchOnReconnect: false,
    networkMode: "always",
    enabled,
    queryFn: async (ctx) =>
      parseSearchResults(
        await transport.request("knowledge.documents.search", { query: text, limit: KNOWLEDGE_SEARCH_LIMIT }, readRequest(ctx)),
        KNOWLEDGE_SEARCH_LIMIT,
      ),
  });
  const failure = useWithdrawal(query, queryKey);
  return {
    ...query,
    queryKey,
    failure,
    /** A recheck failed for a passing reason, once settled: the results stay, marked. */
    stale: query.isRefetchError && query.fetchStatus === "idle" && query.data !== undefined,
  };
}
