import { hashKey, type QueryKey } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../runtime";
import { readMessages } from "./messages";
import { type ReadFailure, useReadFailure } from "./read-failure";
import { markPressed } from "./read-retry";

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

/** What focus may move to once a Try again is answered: a heading, or a notice that says something. */
const FOCUS_TARGETS = 'h1, h2, h3, [role="alert"], [role="status"]';

/** How long a region with nothing to focus yet is watched for its heading or notice. */
const FOCUS_WAIT_MS = 10_000;

const says = (el: Element | null | undefined): el is HTMLElement => el instanceof HTMLElement && (el.textContent ?? "").trim() !== "";

/** True when no control has focus: the body has it, or the focused element has left the page. */
function focusIsFree(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected;
}

/**
 * Focus `el`. Headings, notices and regions are not focusable by default: a `tabindex="-1"`
 * added for this keeps them out of the tab order and is removed again when they lose focus.
 * A blur that leaves `el` focused (the window lost focus) keeps it, so focus is still there
 * when the person comes back.
 */
function focusInPlace(el: HTMLElement) {
  if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) {
    el.setAttribute("tabindex", "-1");
    const release = () => {
      if (document.activeElement === el) return;
      el.removeAttribute("tabindex");
      el.removeEventListener("blur", release);
    };
    el.addEventListener("blur", release);
  }
  el.focus();
}

/**
 * What names the content of `region`: the notice it sits in, when a new notice took over the
 * old one's elements, else its first heading or notice with text. Never outside its screen.
 */
function targetIn(region: HTMLElement): HTMLElement | undefined {
  const screenRoot = region.closest("main");
  const enclosing = region.closest(FOCUS_TARGETS);
  if (says(enclosing) && (!screenRoot || screenRoot.contains(enclosing))) return enclosing;
  return Array.from(region.querySelectorAll(FOCUS_TARGETS)).find(says);
}

/**
 * Called when a focused Try again leaves the page because its read was answered (the data
 * loaded, or a different notice replaced it). Without this, focus falls to the document
 * body. Once the new content is committed, and only if nothing else took focus meanwhile:
 * - the region is the nearest ancestor still on the page, within the screen's own `main`.
 *   When the whole screen was replaced (a workspace change remounts it), it is the new
 *   screen's `main` in the same place; with none, focus is left alone;
 * - focus moves to what names the region's content (`targetIn`);
 * - while the content is still loading and nothing names it yet, focus waits on the region
 *   itself and moves to its heading or notice when that arrives, if focus is still there.
 */
function keepFocusNear(button: HTMLElement) {
  // The ancestors inside the screen, up to and including its `main`, then the shell's above it.
  const inScreen: HTMLElement[] = [];
  const above: HTMLElement[] = [];
  let pastMain = false;
  for (let el = button.parentElement; el && el !== document.body; el = el.parentElement) {
    (pastMain ? above : inScreen).push(el);
    if (el.tagName === "MAIN") pastMain = true;
  }
  setTimeout(() => {
    if (!focusIsFree()) return;
    const region =
      inScreen.find((el) => el.isConnected) ?? above.find((el) => el.isConnected)?.querySelector<HTMLElement>("main") ?? undefined;
    if (!region) return;
    const target = targetIn(region);
    if (target) {
      focusInPlace(target);
      return;
    }
    focusInPlace(region);
    const observer = new MutationObserver(() => {
      if (document.activeElement !== region) return stop();
      const next = targetIn(region);
      if (next) {
        stop();
        focusInPlace(next);
      }
    });
    const timer = setTimeout(() => stop(), FOCUS_WAIT_MS);
    function stop() {
      observer.disconnect();
      clearTimeout(timer);
    }
    observer.observe(region, { childList: true, subtree: true, characterData: true });
  }, 0);
}

/**
 * "Try again", honouring the server's `retryAfterMs`: until the wait is over the button
 * stays focusable but inert, with the remaining time as its reason. While `busy` (a
 * retry is in flight) it is inert in the same way, with "Trying again…" as its reason.
 * It is one button in one place for every state, so focus stays on it. When its read is
 * answered and the button leaves while focused, focus moves to the new content
 * (`keepFocusNear`).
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
  const buttonRef = useRef<HTMLButtonElement>(null);
  // A layout cleanup runs before the button leaves the document, so it can still tell whether it had focus.
  useLayoutEffect(() => {
    const button = buttonRef.current;
    return () => {
      if (button && document.activeElement === button) keepFocusNear(button);
    };
  }, []);
  return (
    <span className="col" style={{ gap: 4, alignItems: "flex-start" }}>
      <button
        ref={buttonRef}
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

/**
 * Try again for a failed read, shown only when asking again can help (by the shared read
 * rule). `busy` keeps it in place, inert, while a retry runs.
 */
export function ReadRetry({ error, onRetry, busy, className }: { error: unknown; onRetry: () => void; busy: boolean; className?: string }) {
  const failure = useReadFailure(error);
  return failure.retryable ? <RetryAction failure={failure} error={error} onRetry={onRetry} busy={busy} className={className} /> : null;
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
 * would stay busy with the previous workspace's error. It also settles when its fetch
 * stops without an answer, cancelled back to the failure it started from: nothing is in
 * flight any more, so the button is ready again.
 *
 * The retry's fetch is a person's press, so it asks for a fresh answer (`markPressed`).
 */
export function useRetryInPlace(query: RetryableRead): { failed: boolean; error: unknown; busy: boolean; retry: () => void } {
  const [held, setHeld] = useState<{ error: unknown; count: number; key: string; fetched: boolean } | null>(null);
  const key = hashKey(query.queryKey);
  const settled =
    held !== null && (held.key !== key || query.errorUpdateCount !== held.count || (!query.isFetching && (!query.isError || held.fetched)));
  if (settled) setHeld(null);
  // Seen in flight: from now on, a stop without a new failure (a cancel) settles the retry.
  else if (held !== null && !held.fetched && query.isFetching) setHeld({ ...held, fetched: true });
  const inFlight = held !== null && !settled ? held : null;
  const busy = inFlight !== null;
  const retry = () => {
    // A caller may offer Try again while a retry is still held (one that never answered, say):
    // the notice keeps explaining the failure it showed, not the pending query's empty error.
    setHeld({ error: inFlight ? inFlight.error : query.error, count: query.errorUpdateCount, key, fetched: false });
    const unmark = markPressed(query.queryKey);
    void Promise.resolve(query.refetch()).finally(unmark);
  };
  return { failed: busy || query.isError, error: inFlight ? inFlight.error : query.error, busy, retry };
}
