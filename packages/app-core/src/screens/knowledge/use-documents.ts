import { RpcError } from "@dewee/core";
import { type InfiniteData, type QueryKey, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { type ReadFailure, useReadFailure } from "../../shared/read-failure";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { type DocumentFilter, type DocumentPage, type KnowledgeDocument, parseDocumentDetail, parseDocumentPage } from "./documents";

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
export const KNOWLEDGE_RECHECK_MS = 60_000;

/**
 * Re-read on a timer while something read is held, including after a passing failure that left
 * it on screen marked as possibly out of date. Once nothing is held (never read, or withdrawn),
 * nothing is asked again on a timer: the next read is a person's Try again or the page becoming
 * visible again. After a failure whose server asked for a longer wait (a rate limit's
 * `retryAfterMs`), the next timed read waits that long.
 */
function recheckWhileHeld(query: { state: { data: unknown; error: unknown } }): number | false {
  if (query.state.data === undefined) return false;
  const wait = query.state.error instanceof RpcError ? (query.state.error.retryAfterMs ?? 0) : 0;
  return Math.max(KNOWLEDGE_RECHECK_MS, wait);
}

/**
 * Removes what a query read once a failure withdraws it, so the notice holds until the next
 * successful read: a later passing failure (offline, 5xx, rate limit) finds nothing to show.
 * The screen hides the data from the failing render on; this drops it from memory after it.
 */
function useWithdrawal(query: { isError: boolean; error: unknown; errorUpdatedAt: number }, queryKey: QueryKey): ReadFailure {
  const queryClient = useQueryClient();
  const failure = useReadFailure(query.error);
  const withdrawn = query.isError && withdraws(failure);
  const keyNow = useRef(queryKey);
  keyNow.current = queryKey;
  // Run for every withdrawing failure, not only the first: each one may follow a new answer.
  const failedAt = withdrawn ? query.errorUpdatedAt : 0;
  useEffect(() => {
    if (!failedAt) return;
    const held = queryClient.getQueryCache().find({ queryKey: keyNow.current, exact: true });
    if (held && held.state.data !== undefined) held.setState({ data: undefined, dataUpdatedAt: 0 });
  }, [failedAt, queryClient]);
  return failure;
}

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

/**
 * A failure that withdraws what was read: the person may no longer see it (denied, not a member,
 * signed out), it is gone or hidden (not found), or the feature was switched off. Data read
 * earlier is then never shown beside the notice. Anything else is a transient failure, after
 * which the last answer stays on screen, marked as possibly out of date.
 */
export function withdraws(failure: ReadFailure): boolean {
  if (failure.noAnswer) return false;
  switch (failure.kind) {
    case "denied":
    case "not-member":
    case "not-found":
    case "signed-out":
    case "unsupported":
    case "invalid":
    case "unreadable":
      return true;
    case "unavailable":
      return !failure.retryable;
    default:
      return false;
  }
}
