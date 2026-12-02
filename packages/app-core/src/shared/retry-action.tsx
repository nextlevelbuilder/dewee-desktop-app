import { hashKey, type QueryKey } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useT } from "../runtime";
import { readMessages } from "./messages";
import type { ReadFailure } from "./read-failure";

/** When each failed read may be retried, so a re-render never restarts the server's requested wait. */
const readyAtByError = new WeakMap<object, number>();

function readyAt(error: unknown, waitMs: number): number {
  if (error === null || typeof error !== "object") return Date.now() + waitMs;
  let at = readyAtByError.get(error);
  if (at === undefined) {
    at = Date.now() + waitMs;
    readyAtByError.set(error, at);
  }
  return at;
}

/**
 * "Try again", honouring the server's `retryAfterMs`: until the wait is over the button
 * stays focusable but inert, with the remaining time as its reason. While `busy` (a
 * retry is in flight) it is inert in the same way, with "Trying again…" as its reason.
 * It is one button in one place for every state, so focus stays on it.
 */
export function RetryAction({
  failure,
  error,
  onRetry,
  busy = false,
  className = "btn",
}: {
  failure: ReadFailure;
  error: unknown;
  onRetry: () => void;
  busy?: boolean;
  className?: string;
}) {
  const t = useT(readMessages);
  const id = useId();
  const at = failure.retryAfterMs === undefined ? 0 : readyAt(error, failure.retryAfterMs);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (now >= at) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(1000, at - now));
    return () => clearTimeout(timer);
  }, [now, at]);
  const waitS = Math.ceil((at - now) / 1000);
  const waiting = waitS > 0;
  const inert = waiting || busy;
  // Announced once, when a wait this control showed is over; never every second.
  const [waited, setWaited] = useState(waiting);
  if (waiting && !waited) setWaited(true);
  return (
    <span className="col" style={{ gap: 4, alignItems: "flex-start" }}>
      <button
        type="button"
        className={className}
        aria-disabled={inert || undefined}
        aria-describedby={inert ? id : undefined}
        onClick={inert ? undefined : onRetry}
      >
        {t("retry")}
      </button>
      {inert && (
        <span id={id} className="small muted">
          {busy ? t("retrying") : t("retryIn", { s: waitS })}
        </span>
      )}
      <span className="sr" role="status" aria-live="polite">
        {waited && !inert ? t("retryReady") : ""}
      </span>
    </span>
  );
}

/** The parts of a read query that `useRetryInPlace` follows. */
export interface RetryableRead {
  /** The query's key. A retry belongs to one key, so a new key (a workspace switch) drops it. */
  queryKey: QueryKey;
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  errorUpdateCount: number;
  refetch: () => unknown;
}

/**
 * Keeps a failed read's notice on screen while a person's Try again is in flight, so the
 * Try again button (and its focus) stays in place instead of a loading state replacing
 * it. TanStack Query drops a query with no data back to pending when it refetches, so
 * without this the notice would unmount.
 *
 * - `failed` is true while there is a failure to explain: the current one, or the one
 *   being retried while the retry is in flight. `error` is that failure.
 * - `busy` is true while that retry is in flight; pass it to `RetryAction`.
 * - `retry` starts it.
 *
 * A retry settles when the query records a new failure (by its error-update count, since
 * a transport may reject with the same object twice) or stops fetching without one. It is
 * dropped when the query it was started on is gone: the key changed (a workspace or
 * account switch) or the query was removed and created again, which restarts its count.
 * Otherwise the new query's failures could never pass the old count, and the notice
 * would stay busy with the previous workspace's error.
 */
export function useRetryInPlace(query: RetryableRead): { failed: boolean; error: unknown; busy: boolean; retry: () => void } {
  const [held, setHeld] = useState<{ error: unknown; count: number; key: string } | null>(null);
  const key = hashKey(query.queryKey);
  const settled = held !== null && (held.key !== key || query.errorUpdateCount !== held.count || (!query.isFetching && !query.isError));
  if (settled) setHeld(null);
  const inFlight = held !== null && !settled ? held : null;
  const busy = inFlight !== null;
  const retry = () => {
    // A caller may offer Try again while a retry is still held (one that never answered, say):
    // the notice keeps explaining the failure it showed, not the pending query's empty error.
    setHeld({ error: inFlight ? inFlight.error : query.error, count: query.errorUpdateCount, key });
    void query.refetch();
  };
  return { failed: busy || query.isError, error: inFlight ? inFlight.error : query.error, busy, retry };
}
