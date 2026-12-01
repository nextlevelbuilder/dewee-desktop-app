import { DemoBadge, Icon, StateNotice } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import { useT } from "../../runtime";
import { laneMessages } from "./messages";
import { classifyError } from "./model";
import "./lane.css";

/** Explains a failed read: not offered, needs sign-in, not found, or retryable error. */
export function LoadError({ error, onRetry, notFoundBody }: { error: unknown; onRetry: () => void; notFoundBody?: string }) {
  const t = useT(laneMessages);
  const kind = classifyError(error);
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
  if (kind === "unavailable" || kind === "not-found")
    return (
      <StateNotice
        title={kind === "unavailable" ? t("unavailableTitle") : t("notFoundTitle")}
        body={kind === "unavailable" ? t("unavailableBody") : notFoundBody}
        action={
          <Link className="btn" to="/">
            {t("backHome")}
          </Link>
        }
      />
    );
  return (
    <StateNotice
      tone="bad"
      title={t("errorTitle")}
      body={t("errorBody")}
      action={
        <button type="button" className="btn" onClick={onRetry}>
          {t("retry")}
        </button>
      }
    />
  );
}

/**
 * Controls that would change policy or run something, shown disabled in this
 * build. The reason is visible text (disabled buttons cannot take focus, so a
 * tooltip alone would hide it) and is linked to each control.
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

/** Platform shortcut label: ⌘ glyphs on macOS, Ctrl elsewhere. */
export function shortcut(mac: string, other: string): string {
  return typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac") ? mac : other;
}
