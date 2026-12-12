import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import type { ReadFailure } from "../../shared/read-failure";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { type DocumentFilter, type DocumentPage, type KnowledgeDocument, parseDocumentDetail, parseDocumentPage } from "./documents";

/**
 * The Knowledge screen's reads. Keys start with the workspace id, so a workspace switch never
 * shows the previous workspace's documents; the list key carries its filter, since the server's
 * cursor belongs to one filter and page size. Payloads are mapped from `unknown` here.
 */
function useScope(): string {
  return useSession((s) => s.workspace?.id ?? "none");
}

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
  });
  return { ...query, queryKey };
}

/** How often an open document is read again, so a revoked one leaves the screen. */
export const DOCUMENT_RECHECK_MS = 60_000;

/**
 * One document with its text. It is read again while open (every `DOCUMENT_RECHECK_MS` and when
 * the window regains focus), and its text is not kept once the detail closes (`gcTime: 0`), so a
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
    // Not after a failure: a refused or missing document is not asked for again on a timer.
    refetchInterval: (q) => (q.state.status === "error" ? false : DOCUMENT_RECHECK_MS),
    refetchOnWindowFocus: true,
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseDocumentDetail(await transport.request("knowledge.documents.get", { documentId }, readRequest(ctx))),
  });
  return { ...query, queryKey };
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
