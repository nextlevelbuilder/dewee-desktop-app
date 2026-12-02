import { Button, Chip, DemoBadge, StateNotice } from "@dewee/ui";
import { type ComponentProps, type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { Link, useLocation } from "react-router";
import { useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction } from "../../shared/retry-action";
import { shellMessages } from "../../shell/messages";
import { type CardStatus, STATUS_VIEW } from "./board";
import { workMessages } from "./messages";
import { safeReturnPath } from "./return-path";

/** Status chip: always label plus tone, never colour alone. */
export function StatusChip({ status, children }: { status: CardStatus; children?: ReactNode }) {
  const t = useT(workMessages);
  return <Chip tone={STATUS_VIEW[status].tone}>{children ?? t(`status.${status}`)}</Chip>;
}

/** Raw identifiers stay collapsed, with a copy action, outside the primary UI. */
export function TechDetails({ rows }: { rows: { label: string; value: string | undefined }[] }) {
  const t = useT(workMessages);
  const [copied, setCopied] = useState<string | null>(null);
  const present = rows.filter((r): r is { label: string; value: string } => !!r.value);
  if (present.length === 0) return null;
  const copy = (value: string) => {
    navigator.clipboard?.writeText(value).then(
      () => setCopied(value),
      () => setCopied(null),
    );
  };
  return (
    <details className="small muted">
      <summary style={{ cursor: "pointer" }}>{t("techDetails")}</summary>
      <dl className="col" style={{ gap: 4, margin: "8px 0 0" }}>
        {present.map((r) => (
          <div key={r.label} className="row" style={{ gap: 6 }}>
            <dt>{r.label}</dt>
            <dd className="mono grow" style={{ margin: 0, overflowWrap: "anywhere" }}>
              {r.value}
            </dd>
            <Button small variant="ghost" onClick={() => copy(r.value)} aria-label={`${t("copy")} ${r.label}`}>
              {copied === r.value ? t("copied") : t("copy")}
            </Button>
          </div>
        ))}
      </dl>
    </details>
  );
}

/**
 * Button that stays focusable when it cannot act, so keyboard and screen-reader
 * users reach it and hear why: `aria-disabled`, a click that does nothing, and
 * `describedBy` pointing at a visible reason the caller renders. The blocked look comes
 * from the shared `[aria-disabled="true"]` style in @dewee/ui.
 */
export function GuardedButton({
  blocked,
  describedBy,
  onClick,
  style,
  ...rest
}: ComponentProps<typeof Button> & { blocked: boolean; describedBy?: string }) {
  return (
    <Button
      {...rest}
      aria-disabled={blocked || undefined}
      aria-describedby={blocked ? describedBy : rest["aria-describedby"]}
      style={style}
      onClick={blocked ? undefined : onClick}
    />
  );
}

/** A control that cannot act in this build, with its reason visible and announced. */
export function DisabledAction({
  label,
  reason,
  variant = "secondary",
  small,
}: {
  label: string;
  reason: string;
  variant?: "primary" | "secondary" | "success" | "danger" | "ghost";
  small?: boolean;
}) {
  const id = useId();
  return (
    <span className="col" style={{ gap: 2, alignItems: "flex-start" }}>
      <GuardedButton variant={variant} small={small} blocked describedBy={id}>
        {label}
      </GuardedButton>
      <span id={id} className="small muted" style={{ maxWidth: 260 }}>
        {reason}
      </span>
    </span>
  );
}

/** Sign in again, then come back to this exact page, as long as it is a safe app path. */
export function SignInAgain() {
  const t = useT(workMessages);
  const location = useLocation();
  const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
  return (
    <Link className="btn-p" to="/login" state={from ? { from } : undefined}>
      {t("signIn")}
    </Link>
  );
}

/**
 * Load failure with one next action, explained by the shared read helpers
 * (`useReadFailure`, on top of `classifyError` with `operation: "read"`):
 * - an expired session offers sign-in, which returns here;
 * - Try again is offered only when asking again can help, after any wait the server
 *   asked for (a countdown); "Dewee didn't answer" only when no answer arrived;
 * - a refusal, a lost membership or a reply this version cannot read says so, with
 *   `next`, the action offered when retrying cannot help;
 * - `notFound`, when given, replaces the notice for a read of something that is not there.
 * Called with no `error` (a read that never answered in time), it offers Try again.
 * `busy` marks a Try again in flight (see `useRetryInPlace`): the notice and the button stay
 * where they are, the button inert with its reason, so focus stays on it.
 */
export function LoadError({
  error,
  onRetry,
  next,
  notFound,
  busy = false,
}: {
  error?: unknown;
  onRetry: () => void;
  next?: ReactNode;
  notFound?: ReactNode;
  busy?: boolean;
}) {
  const t = useT(workMessages);
  const failure = useReadFailure(error);
  switch (failure.kind) {
    case "signed-out":
      return <StateNotice title={t("signedOut")} body={t("signedOutBody")} action={<SignInAgain />} />;
    case "denied":
      return <StateNotice title={t("noAccess")} body={t("noAccessBody")} action={next} />;
    case "not-member":
      return <StateNotice tone="bad" title={t("notMember")} body={t("notMemberBody")} action={next} />;
    case "unreadable":
      return <StateNotice tone="bad" title={t("unreadable")} body={t("unreadableBody")} action={next} />;
    case "not-found":
      if (notFound) return <>{notFound}</>;
      break;
  }
  if (!failure.retryable) return <StateNotice tone="bad" title={t("loadError")} body={t("rejectedBody")} action={next} />;
  return (
    <StateNotice
      tone="bad"
      title={t("loadError")}
      body={t(failure.noAnswer ? "loadErrorBody" : "loadErrorRetryBody")}
      action={<RetryAction failure={failure} error={error} onRetry={onRetry} busy={busy} />}
    />
  );
}

/** A raw identifier in a primary view: short form plus a copy action for the full value. */
export function CopyId({ value, label }: { value: string; label: string }) {
  const t = useT(workMessages);
  const [copied, setCopied] = useState(false);
  const short = value.length > 12 ? `${value.slice(0, 10)}…` : value;
  return (
    <span className="row" style={{ gap: 4 }}>
      <span className="mono small" title={value}>
        {short}
      </span>
      <Button
        small
        variant="ghost"
        aria-label={`${t("copy")} ${label}`}
        onClick={() =>
          navigator.clipboard?.writeText(value).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? t("copied") : t("copy")}
      </Button>
    </span>
  );
}

/** Localized DEMO DATA marker for screens that render samples. */
export function WorkDemoBadge() {
  const t = useT(shellMessages);
  return <DemoBadge label={t("demo")} title={t("demoTitle")} />;
}

/** Segmented control for tabs and view toggles. */
export function Segmented<V extends string>({
  label,
  value,
  options,
  onChange,
  role = "group",
}: {
  label: string;
  value: V;
  options: { value: V; label: ReactNode }[];
  onChange: (v: V) => void;
  /** "tablist" uses roving arrow-key focus; "group" is a set of pressed/unpressed toggles. */
  role?: "group" | "tablist";
}) {
  const tabs = role === "tablist";
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = options.findIndex((o) => o.value === value);
    const next = options[(i + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length];
    if (!next) return;
    e.preventDefault();
    onChange(next.value);
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>("button");
    buttons[options.indexOf(next)]?.focus();
  };
  const items = options.map((o) => {
    const on = o.value === value;
    const common = {
      type: "button" as const,
      tabIndex: on ? 0 : -1,
      className: on ? "btn btn-sm" : "btn-g btn-sm",
      style: on ? { border: 0, boxShadow: "var(--shadow-2)", fontWeight: 600 } : undefined,
      onClick: () => onChange(o.value),
    };
    return tabs ? (
      <button key={o.value} role="tab" aria-selected={on} {...common}>
        {o.label}
      </button>
    ) : (
      <button key={o.value} aria-pressed={on} {...common} tabIndex={0}>
        {o.label}
      </button>
    );
  });
  const style = { gap: 4, background: "var(--paper-2)", border: "1px solid var(--rule)", borderRadius: 12, padding: 4 };
  return tabs ? (
    <div role="tablist" aria-label={label} onKeyDown={onKey} className="row" style={style}>
      {items}
    </div>
  ) : (
    <fieldset className="row" style={{ ...style, margin: 0, minWidth: 0 }}>
      <legend className="sr">{label}</legend>
      {items}
    </fieldset>
  );
}
