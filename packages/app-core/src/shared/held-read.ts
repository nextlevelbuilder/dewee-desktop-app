import { RpcError } from "@dewee/core";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { type ReadFailure, useReadFailure } from "./read-failure";

/**
 * Reads whose answer may be taken away while it is on screen (a document, the activity feed, the
 * connector inventory). Such a read is rechecked while open, is not kept once closed, and is
 * removed from memory when a failure withdraws it, so a revoked answer never comes back from
 * cache. Screens pair these with `gcTime: 0`, `refetchOnWindowFocus: true` and
 * `networkMode: "always"` (an offline read fails with a retry instead of waiting without a word).
 */

/** How often an open read is asked again, so an answer whose access was revoked leaves the screen. */
export const HELD_RECHECK_MS = 60_000;

/**
 * Re-read on a timer while something read is held, including after a passing failure that left
 * it on screen marked as possibly out of date. Once nothing is held (never read, or withdrawn),
 * nothing is asked again on a timer: the next read is a person's Try again or the page becoming
 * visible again (the focus manager follows `visibilitychange` only). After a failure whose server
 * asked for a longer wait (a rate limit's `retryAfterMs`), the next timed read waits that long.
 */
export function recheckWhileHeld(query: { state: { data: unknown; error: unknown } }): number | false {
  if (query.state.data === undefined) return false;
  const wait = query.state.error instanceof RpcError ? (query.state.error.retryAfterMs ?? 0) : 0;
  return Math.max(HELD_RECHECK_MS, wait);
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

/**
 * Removes what a query read once a failure withdraws it, so the notice holds until the next
 * successful read: a later passing failure (offline, 5xx, rate limit) finds nothing to show.
 * The screen hides the data from the failing render on; this drops it from memory after it.
 */
export function useWithdrawal(query: { isError: boolean; error: unknown; errorUpdatedAt: number }, queryKey: QueryKey): ReadFailure {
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
