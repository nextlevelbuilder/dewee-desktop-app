import { DemoBadge, Icon, StateNotice } from "@dewee/ui";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Link, useLocation } from "react-router";
import { useConnectionState, useT } from "../../runtime";
import { laneMessages } from "./messages";
import { type ReadFailure, type ReadFailureKind, readFailure } from "./model";
import "./lane.css";

type LaneKey = keyof (typeof laneMessages)["en"];

/**
 * A failed read explained with the shared classifier against the transport's
 * current state. The notice follows that state: a sign-out while the notice is
 * on screen turns an ambiguous denial into "sign in", as the query retry rule does.
 */
export function useReadFailure(error: unknown): ReadFailure {
  return readFailure(error, useConnectionState());
}

/** Title and body for each kind of failed read. */
function copyFor({ kind, retryable, noAnswer }: ReadFailure): { title: LaneKey; body: LaneKey } {
  switch (kind) {
    case "signed-out":
      return { title: "signedOutTitle", body: "signedOutBody" };
    case "denied":
      return { title: "deniedTitle", body: "deniedBody" };
    case "not-member":
      return { title: "notMemberTitle", body: "notMemberBody" };
    case "not-found":
      return { title: "notFoundTitle", body: "notFoundBody" };
    case "unsupported":
      return { title: "unavailableTitle", body: "unavailableBody" };
    case "invalid":
      return { title: "invalidTitle", body: "invalidBody" };
    case "rate-limited":
      return { title: "rateLimitedTitle", body: "rateLimitedBody" };
    case "unavailable":
      // A server that says retrying will not help is refusing for good: it does not offer this.
      return retryable
        ? { title: "unavailableNowTitle", body: "unavailableNowBody" }
        : { title: "unavailableTitle", body: "unavailableBody" };
    case "unreadable":
      return { title: "errorTitle", body: "unreadableBody" };
    default:
      // "The server didn't answer" only when it did not; a server that answered and flagged a retry gets neutral words.
      return { title: "errorTitle", body: noAnswer ? "errorBody" : retryable ? "errorRetryBody" : "errorFinalBody" };
  }
}

const BAD_TONE = new Set<ReadFailureKind>(["unknown", "unreadable", "invalid"]);

/**
 * The one notice explaining a failed read on a screen, for every kind the shared
 * classifier knows. Each has a human message and one next action: sign in (and
 * come back here afterwards), try again when retrying can help, or go back Home.
 */
export function LoadError({ error, onRetry, notFoundBody }: { error: unknown; onRetry: () => void; notFoundBody?: string }) {
  const t = useT(laneMessages);
  const location = useLocation();
  const failure = useReadFailure(error);
  const { title, body } = copyFor(failure);
  const action =
    failure.kind === "signed-out" ? (
      <Link className="btn-p" to="/login" state={{ from: `${location.pathname}${location.search}${location.hash}` }}>
        {t("signIn")}
      </Link>
    ) : failure.retryable ? (
      <RetryAction failure={failure} error={error} onRetry={onRetry} />
    ) : (
      <Link className="btn" to="/">
        {t("backHome")}
      </Link>
    );
  return (
    <StateNotice
      tone={BAD_TONE.has(failure.kind) ? "bad" : undefined}
      title={t(title)}
      body={failure.kind === "not-found" && notFoundBody ? notFoundBody : t(body)}
      action={action}
    />
  );
}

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
 * "Try again", honouring the server's `retryAfterMs`: until the wait is over the
 * button stays focusable but inert, with the remaining time as its reason.
 */
export function RetryAction({
  failure,
  error,
  onRetry,
  className = "btn",
}: {
  failure: ReadFailure;
  error: unknown;
  onRetry: () => void;
  className?: string;
}) {
  const t = useT(laneMessages);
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
  // Announced once, when a wait this control showed is over; never every second.
  const [waited, setWaited] = useState(waiting);
  if (waiting && !waited) setWaited(true);
  // One button in one place for both states, so focus stays on it when the wait ends.
  return (
    <span className="col" style={{ gap: 4, alignItems: "flex-start" }}>
      <button
        type="button"
        className={waiting ? `${className} ak-off` : className}
        aria-disabled={waiting || undefined}
        aria-describedby={waiting ? id : undefined}
        onClick={waiting ? undefined : onRetry}
      >
        {t("retry")}
      </button>
      {waiting && (
        <span id={id} className="small muted">
          {t("retryIn", { s: waitS })}
        </span>
      )}
      <span className="sr" role="status" aria-live="polite">
        {waited && !waiting ? t("retryReady") : ""}
      </span>
    </span>
  );
}

/**
 * Controls that would change policy or run something, shown switched off in
 * this build. The reason is visible text linked to each control, which stays
 * focusable (see `OffButton`) so keyboard and screen-reader users reach it.
 */
export function ActionsOff({ reason, children }: { reason: string; children: (describedBy: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="row wrap">{children(id)}</div>
      <span id={id} className="small muted row" style={{ gap: 6 }}>
        <Icon name="lock" size={12} />
        {reason}
      </span>
    </div>
  );
}

/**
 * A switched-off button: `aria-disabled` keeps it in the tab order so the
 * linked reason is announced, and it has no handler, so activating it does
 * nothing. Native `disabled` would hide both the control and its reason.
 */
export function OffButton({
  describedBy,
  className = "btn",
  label,
  children,
}: {
  describedBy: string;
  className?: string;
  label?: string;
  children: ReactNode;
}) {
  return (
    <button type="button" className={`${className} ak-off`} aria-disabled="true" aria-describedby={describedBy} aria-label={label}>
      {children}
    </button>
  );
}

/** A value the server did not report: a dash on screen, words for assistive technology. */
export function NotReported() {
  const t = useT(laneMessages);
  return (
    <span>
      <span aria-hidden="true">—</span>
      <span className="sr">{t("notReported")}</span>
    </span>
  );
}

export function StatCard({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="card pad">
      <div className="eyebrow">{label}</div>
      <div className="h2" style={{ marginTop: 4 }}>
        {value}
      </div>
      {note && <div className="small muted">{note}</div>}
    </div>
  );
}

export function LaneDemoBadge() {
  const t = useT(laneMessages);
  return <DemoBadge label={t("demo")} title={t("demoTitle")} />;
}

/** Platform shortcut label: ⌘ glyphs on Apple platforms, Ctrl elsewhere. */
export function shortcut(mac: string, other: string): string {
  if (typeof navigator === "undefined") return other;
  const nav: Navigator & { userAgentData?: { platform?: string } } = navigator;
  const platform = nav.userAgentData?.platform || nav.userAgent;
  return /mac|iphone|ipad/i.test(platform) ? mac : other;
}
