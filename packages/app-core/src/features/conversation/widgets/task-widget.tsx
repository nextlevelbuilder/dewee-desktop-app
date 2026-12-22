import { Chip, Icon } from "@dewee/ui";
import { useState } from "react";
import { Link } from "react-router";
import { useRuntime, useT } from "../../../runtime";
import type { TaskWidgetData } from "../types";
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
                <span data-find="off" style={{ color: "var(--success-ink)" }}>
                  {t("stepDone")}
                </span>{" "}
                · {s.label}
              </>
            )}
            {s.status === "waiting" && (
              <b>
                <span data-find="off">{t("stepWaiting")}</span> · {s.label}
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
