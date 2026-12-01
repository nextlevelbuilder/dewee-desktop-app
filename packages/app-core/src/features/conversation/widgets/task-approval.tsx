import { formatTime, formatVnd } from "@dewee/core";
import { Chip, Icon } from "@dewee/ui";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useLocale, useRuntime, useT } from "../../../runtime";
import { useSession } from "../../../shell/session";
import type { ApprovalWidgetData, TaskWidgetData } from "../types";
import { OffButton } from "../ui-helpers";
import { widgetMessages } from "../widget-messages";

/** Agent task progress: steps, waiting-on-human, Open task, trace and Stop. */
export function TaskWidget({ data }: { data: TaskWidgetData }) {
  const t = useT(widgetMessages);
  const { demo } = useRuntime();
  const [stopped, setStopped] = useState(false);
  const done = data.steps.filter((s) => s.status === "done").length;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group of task details inside a message, not a form fieldset
    <div className="widget lift" style={{ marginTop: 6 }} role="group" aria-label={`${t("task", { id: data.taskId })}: ${data.title}`}>
      <div className="whead">
        <span className="mono">{t("task", { id: data.taskId })}</span>
        <b className="grow">{data.title}</b>
        {stopped ? <Chip tone="neutral">{t("stoppedChip")}</Chip> : <Chip>{t("running", { done, total: data.steps.length })}</Chip>}
      </div>
      <ol className="col s13 sub" style={{ margin: 0, padding: "12px 14px 12px 32px", gap: 5 }}>
        {data.steps.map((s) => (
          <li
            key={s.label}
            className={s.status === "pending" ? "muted" : undefined}
            style={s.status === "waiting" ? { color: "var(--ink)" } : undefined}
          >
            {s.status === "done" && (
              <>
                <span style={{ color: "var(--success-ink)" }}>{t("stepDone")}</span> · {s.label}
              </>
            )}
            {s.status === "waiting" && (
              <b>
                {t("stepWaiting")} · {s.label}
              </b>
            )}
            {s.status === "pending" && (
              <>
                <span className="sr">{t("stepPending")}: </span>
                {s.label}
              </>
            )}
            {s.source && <span className="muted"> · {s.source}</span>}
          </li>
        ))}
      </ol>
      <div className="wfoot">
        <Link to={`/tasks/${encodeURIComponent(data.taskId)}`}>{t("openTask")}</Link>
        {data.traceId && <span className="mono">· {t("trace", { id: data.traceId })}</span>}
        <span style={{ marginLeft: "auto" }} />
        {stopped ? (
          <span className="small" role="status">
            {t("stoppedDemo")}
          </span>
        ) : demo ? (
          <button type="button" className="btn-g btn-sm" onClick={() => setStopped(true)}>
            <Icon name="stop" size={13} />
            {t("stop")}
          </button>
        ) : (
          <OffButton className="btn-g btn-sm" reason={t("stopTaskOff")}>
            {t("stop")}
          </OffButton>
        )}
      </div>
    </div>
  );
}

/**
 * Trusted approval card. Only the named decider sees decision buttons; the Gateway
 * rechecks authority at execution, so this is a presentation hint, not a permission.
 */
export function ApprovalCard({ data }: { data: ApprovalWidgetData }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const me = useSession((s) => s.user);
  const [decision, setDecision] = useState<"approved" | "denied" | null>(null);
  const isDecider = !!me && me.id === data.deciderId;
  const expired = data.expiresAt <= Date.now();

  let actions: ReactNode;
  if (decision) {
    actions = (
      <div role="status">
        <Chip tone={decision === "approved" ? "ok" : "bad"}>{decision === "approved" ? t("approvedDemo") : t("deniedDemo")}</Chip>
      </div>
    );
  } else if (expired) {
    actions = <Chip tone="warn">{t("expired")}</Chip>;
  } else if (!isDecider) {
    actions = <div className="small muted">{t("notDecider", { name: data.deciderName })}</div>;
  } else if (demo) {
    actions = (
      <>
        <div className="row wrap">
          <button type="button" className="btn-p" onClick={() => setDecision("approved")}>
            {t("approve")}
          </button>
          <OffButton className="btn" reason={t("editDraftOff")}>
            {t("editDraft")}
          </OffButton>
          <button type="button" className="btn-d" onClick={() => setDecision("denied")}>
            {t("deny")}
          </button>
        </div>
        <div className="small muted">{t("demoDecision")}</div>
      </>
    );
  } else {
    actions = (
      <div className="row wrap">
        <Link className="btn-p" to="/inbox">
          {t("decideInInbox")}
        </Link>
      </div>
    );
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group of decision controls inside a message, not a form fieldset
    <div
      role="group"
      aria-label={t("approvalLabel", { action: data.action })}
      className="widget drum-corner"
      style={{ border: "1.5px solid var(--accent)" }}
    >
      <div className="col" style={{ padding: 14, gap: 10 }}>
        <div className="row small" style={{ color: "var(--accent-ink)", fontWeight: 600, gap: 6 }}>
          <Icon name="shield" size={14} strokeWidth={2} />
          {t("approvalHead", { name: data.deciderName })}
        </div>
        <b style={{ fontSize: 15 }}>{data.action}</b>
        <dl className="s13" style={{ display: "grid", gridTemplateColumns: "100px 1fr", gap: "4px 12px", margin: 0 }}>
          {data.attachment && (
            <>
              <dt className="muted">{t("attachment")}</dt>
              <dd style={{ margin: 0 }}>{data.attachment}</dd>
            </>
          )}
          {data.amount !== undefined && (
            <>
              <dt className="muted">{t("total")}</dt>
              <dd className="mono" style={{ margin: 0 }}>
                {formatVnd(data.amount)}
              </dd>
            </>
          )}
          <dt className="muted">{t("expires")}</dt>
          <dd style={{ margin: 0 }}>{formatTime(new Date(data.expiresAt), locale)}</dd>
        </dl>
        {actions}
      </div>
    </div>
  );
}
