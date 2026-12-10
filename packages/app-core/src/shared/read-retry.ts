import { type RequestOptions, RpcError, type Transport } from "@dewee/core";
import { hashKey, type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useRuntime } from "../runtime";
import { readFailure } from "./read-failure";

/** Longest server-requested wait worth sitting through automatically; a longer one is left to the person. */
export const AUTO_RETRY_MAX_WAIT_MS = 5_000;

/** TanStack Query's default backoff: 1 s, doubling per failure, at most 30 s. */
const defaultDelay = (failures: number) => Math.min(1000 * 2 ** failures, 30_000);

export interface ReadRetrySource {
  transport: Pick<Transport, "state">;
  queryClient: QueryClient;
  queryKey: QueryKey;
}

/**
 * Retry options for a read query:
 * - At most one automatic retry, and only when the failure is retryable and the
 *   server's `retryAfterMs` (if it sent one) is short. A longer wait is left to the
 *   person, through `RetryAction`'s countdown.
 * - Never for an expired session (`signed-out`), even when the server flags it
 *   retryable: the next action is signing in.
 * - None for a fetch that follows a failure with no data since. That fetch is a
 *   person's Try again (or a remount), so one click sends exactly one request.
 *   TanStack Query restarts its failure count on every fetch, so this reads the
 *   query's own timestamps, which survive the start of a fetch.
 * - The automatic retry waits `max(retryAfterMs, default backoff)`. The delay is only
 *   asked for once `retry` has said yes, so it reads the server's wait directly.
 *
 * The connection is read when the failure is handled, so an ambiguous code reads as
 * signed out (and is not retried) once the transport is signed out.
 */
export function readRetry({ transport, queryClient, queryKey }: ReadRetrySource) {
  return {
    retry: (failures: number, err: unknown): boolean => {
      if (failures >= 1) return false;
      const state = queryClient.getQueryState(queryKey);
      if (state && state.errorUpdatedAt > state.dataUpdatedAt) return false;
      const f = readFailure(err, transport.state());
      if (f.kind === "signed-out") return false;
      return f.retryable && (f.retryAfterMs ?? 0) <= AUTO_RETRY_MAX_WAIT_MS;
    },
    retryDelay: (failures: number, err: unknown): number =>
      Math.max((err instanceof RpcError ? err.retryAfterMs : undefined) ?? 0, defaultDelay(failures)),
  };
}

/** `readRetry` for a query in this runtime, keyed by `queryKey`. */
export function useReadRetry(queryKey: QueryKey) {
  const { transport } = useRuntime();
  const queryClient = useQueryClient();
  return readRetry({ transport, queryClient, queryKey });
}

/** Reads whose next fetch follows a person's Try again, by query hash. */
const pressed = new Set<string>();

/**
 * Marks the next fetch of `queryKey` as a person's Try again, so it asks for a `fresh`
 * answer (`RequestOptions.fresh`). Returns the function that drops the mark, for when the
 * fetch it was meant for did not start.
 */
export function markPressed(queryKey: QueryKey): () => void {
  const key = hashKey(queryKey);
  pressed.add(key);
  return () => pressed.delete(key);
}

/**
 * Refetches a read because a person pressed Try again or Check again, so its fetch asks
 * for a `fresh` answer (`markPressed`). The mark is dropped once the refetch settles, in
 * case the fetch it was meant for never started.
 */
export function refetchPressed(query: { queryKey: QueryKey; refetch: () => unknown }): Promise<unknown> {
  const unmark = markPressed(query.queryKey);
  return Promise.resolve(query.refetch()).finally(unmark);
}

/**
 * The request options for one fetch of a read query: the query's `signal`, so a cancelled
 * fetch (a newer Try again, or the screen leaving) cancels its request, and `fresh` when
 * the fetch follows a person's Try again (`markPressed`). The mark is used once.
 */
export function readRequest({ signal, queryKey }: { signal: AbortSignal; queryKey: QueryKey }): RequestOptions {
  return pressed.delete(hashKey(queryKey)) ? { signal, fresh: true } : { signal };
}
