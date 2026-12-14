import { Skeleton } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { LoadError } from "../../features/work/parts";
import type { RunStep, StepState } from "../../features/work/timeline";
import { useT } from "../../runtime";
import { mcpTaskMessages } from "./messages";

type ViewState = StepState | "pending";

const LINE: Record<ViewState, { color: string; dashed?: boolean }> = {
  done: { color: "var(--success)" },
  current: { color: "var(--accent)" },
  failed: { color: "var(--danger)" },
  stopped: { color: "var(--rule-strong)" },
  unknown: { color: "var(--rule-strong)" },
  pending: { color: "var(--rule-strong)", dashed: true },
};

const TYPE_KEYS = ["tool.call", "activity", "assistant.message"] as const;

export interface TimelineProps {
  steps: RunStep[];
  planned?: { title: string; detail: string }[];
  loading: boolean;
  /** The read failed, or its failure is held in place while a retry runs. */
  failed: boolean;
  /** The failure to explain; its kind decides whether Try again is offered. */
  error: unknown;
  onRetry: () => void;
  /** A Try again is in flight: its button stays in place, inert, so focus stays on it. */
  busy: boolean;
  /** Action offered when retrying cannot help. */
  next?: ReactNode;
  note?: string;
  /** Said when the read holds no step: a line of text, or a host's own notice. */
  empty: ReactNode;
  /** Shown instead of the failure notice when the read answers that the run is not there. */
  notFound?: ReactNode;
  /**
   * False where a host already frames and titles the steps (the conversation's steps panel):
   * the list renders without its own side column and heading.
   */
  framed?: boolean;
  /** The run has steps past the ones read (the server's `has_more`): said under the list. */
  more?: boolean;
}

/** Run steps: done = success, current = accent and bold, pending = dashed and muted. Each carries a text state. */
export function RunTimeline({
  steps,
  planned = [],
  loading,
  failed,
  error,
  onRetry,
  busy,
  next,
  note,
  empty,
  notFound,
  framed = true,
  more = false,
}: TimelineProps) {
  const t = useT(mcpTaskMessages);
  const titleId = useId();
  const typeLabel = (type: string) => {
    const k = TYPE_KEYS.find((x) => x === type);
    return k ? t(`type.${k}`) : t("type.other");
  };
  const rows: { key: string; title: string; detail?: string; state: ViewState }[] = [
    ...steps.map((s) => ({ key: s.key, title: s.title ?? typeLabel(s.type), detail: s.detail, state: s.state as ViewState })),
    ...planned.map((p, i) => ({ key: `planned-${i}`, title: p.title, detail: p.detail, state: "pending" as const })),
  ];
  const body = (
    <>
      {loading ? (
        <div style={{ marginTop: 14 }}>
          <Skeleton lines={4} />
        </div>
      ) : failed ? (
        <div style={{ marginTop: 14 }}>
          <LoadError error={error} onRetry={onRetry} busy={busy} next={next} notFound={notFound} />
        </div>
      ) : rows.length === 0 ? (
        typeof empty === "string" ? (
          <p className="small muted">{empty}</p>
        ) : (
          empty
        )
      ) : (
        <ol className="col" style={{ listStyle: "none", margin: "14px 0 0", padding: 0, gap: 0 }}>
          {rows.map((r) => {
            const line = LINE[r.state];
            return (
              <li
                key={r.key}
                style={{
                  borderLeft: `1.5px ${line.dashed ? "dashed" : "solid"} ${line.color}`,
                  marginLeft: 6,
                  padding: "0 0 16px 16px",
                  position: "relative",
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    position: "absolute",
                    left: -7,
                    top: 3,
                    width: 12,
                    height: 12,
                    borderRadius: "50%",
                    background: r.state === "pending" || r.state === "stopped" || r.state === "unknown" ? "var(--paper)" : line.color,
                    border: `1.5px solid ${line.color}`,
                  }}
                />
                <div style={{ fontWeight: r.state === "current" ? 600 : 500 }} className={r.state === "pending" ? "muted" : undefined}>
                  {r.title}
                  {r.state !== "done" && <span className="small muted"> · {t(`step.${r.state}`)}</span>}
                </div>
                {r.detail && <div className="small muted">{r.detail}</div>}
              </li>
            );
          })}
        </ol>
      )}
      {!loading && !failed && steps.length > 0 && more && <p className="small muted">{t("moreSteps")}</p>}
      {note && <p className="small muted">{note}</p>}
    </>
  );
  if (!framed) return body;
  return (
    <aside className="side" aria-labelledby={titleId} style={{ flex: "1 1 240px", maxWidth: 320, padding: 22 }}>
      <h2 id={titleId} className="eyebrow" style={{ margin: 0 }}>
        {t("run")}
      </h2>
      {body}
    </aside>
  );
}
