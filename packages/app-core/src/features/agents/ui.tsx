import { DemoBadge, Icon, StateNotice } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { Link, useLocation } from "react-router";
import { useT } from "../../runtime";
import { type ReadFailure, type ReadFailureKind, useReadFailure } from "../../shared/read-failure";
import { RetryAction } from "../../shared/retry-action";
import { laneMessages } from "./messages";
import "./lane.css";

type LaneKey = keyof (typeof laneMessages)["en"];

/** Title and body for each kind of failed read. */
function copyFor({ kind, retryable, noAnswer }: ReadFailure): { title: LaneKey; body: LaneKey } {
  // No answer came, so nothing the server said applies: say that, whatever code the transport gave it.
  if (noAnswer) return { title: "errorTitle", body: "errorBody" };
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
      // A server that answered and flagged a retry gets neutral words.
      return { title: "errorTitle", body: retryable ? "errorRetryBody" : "errorFinalBody" };
  }
}

const BAD_TONE = new Set<ReadFailureKind>(["unknown", "unreadable", "invalid"]);

/**
 * The one notice explaining a failed read on a screen, for every kind the shared
 * classifier knows. Each has a human message and one next action: sign in (and
 * come back here afterwards), try again when retrying can help, or go back Home.
 * `busy` marks a Try again in flight (see `useRetryInPlace`): the button stays where
 * it is, inert, with its reason.
 */
export function LoadError({
  error,
  onRetry,
  notFoundBody,
  busy = false,
}: {
  error: unknown;
  onRetry: () => void;
  notFoundBody?: string;
  busy?: boolean;
}) {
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
      <RetryAction failure={failure} error={error} onRetry={onRetry} busy={busy} />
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
