import { DemoBadge, Icon, StateNotice } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import { useT } from "../../runtime";
import { laneMessages } from "./messages";
import { canRetry, classifyError } from "./model";
import { PayloadShapeError } from "./payload";
import "./lane.css";

/**
 * The one notice explaining a failed read on a screen: needs sign-in, no
 * access, not offered, gone, or an error. Retry is offered only when retrying
 * can help; otherwise the action leads back Home.
 */
export function LoadError({ error, onRetry, notFoundBody }: { error: unknown; onRetry: () => void; notFoundBody?: string }) {
  const t = useT(laneMessages);
  const kind = classifyError(error);
  const home = (
    <Link className="btn" to="/">
      {t("backHome")}
    </Link>
  );
  if (kind === "signed-out")
    return (
      <StateNotice
        title={t("signedOutTitle")}
        body={t("signedOutBody")}
        action={
          <Link className="btn-p" to="/login">
            {t("signIn")}
          </Link>
        }
      />
    );
  if (kind === "denied") return <StateNotice title={t("deniedTitle")} body={t("deniedBody")} action={home} />;
  if (kind === "unavailable") return <StateNotice title={t("unavailableTitle")} body={t("unavailableBody")} action={home} />;
  if (kind === "not-found") return <StateNotice title={t("notFoundTitle")} body={notFoundBody} action={home} />;
  const retry = canRetry(error);
  const body = error instanceof PayloadShapeError ? t("unreadableBody") : retry ? t("errorBody") : t("errorFinalBody");
  return (
    <StateNotice
      tone="bad"
      title={t("errorTitle")}
      body={body}
      action={
        retry ? (
          <button type="button" className="btn" onClick={onRetry}>
            {t("retry")}
          </button>
        ) : (
          home
        )
      }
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
