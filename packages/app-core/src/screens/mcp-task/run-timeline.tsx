import { Icon, Skeleton } from "@dewee/ui";
import { type ReactNode, useId, useState } from "react";
import { formatWhen } from "../../features/work/format";
import { LoadError, TechDetails } from "../../features/work/parts";
import type { RunStep, StepState } from "../../features/work/timeline";
import { useLocale, useT } from "../../runtime";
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
  /**
   * Each served step opens to what the server shares about it: its kind, tool, outcome and
   * times, with its id under technical details. Off where a host lists steps only.
   */
  expandable?: boolean;
}

/** What the server shares about one step, shown when the person opens it. */
function StepDetail({ step, kind, id }: { step: RunStep; kind: string; id: string }) {
  const t = useT(mcpTaskMessages);
  const locale = useLocale();
  const when = (d: Date | null | undefined) => (d ? formatWhen(d, locale) : undefined);
  const rows: [string, string | undefined][] = [
    [t("detail.kind"), kind],
    [t("detail.tool"), step.toolName && step.toolName !== step.title ? step.toolName : undefined],
    [t("detail.outcome"), step.closedByRun ? t("outcome.closedWithRun") : t(`outcome.${step.state}`)],
    [t("detail.started"), when(step.at)],
    [t("detail.finished"), when(step.endedAt)],
  ];
  return (
    <div id={id} className="col small" style={{ gap: 6, marginTop: 6 }}>
      <dl className="col" style={{ gap: 2, margin: 0 }}>
        {rows.flatMap(([label, value]) =>
          value
            ? [
                <div key={label} className="row" style={{ gap: 6 }}>
                  <dt className="muted">{label}</dt>
                  <dd style={{ margin: 0 }}>{value}</dd>
                </div>,
              ]
            : [],
        )}
      </dl>
      {step.type === "tool.call" && !step.detail && (
        <p className="muted" style={{ margin: 0 }}>
          {t("detail.notShared")}
        </p>
      )}
      <TechDetails rows={[{ label: t("detail.stepId"), value: step.key }]} />
    </div>
  );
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
  expandable = false,
}: TimelineProps) {
  const t = useT(mcpTaskMessages);
  const titleId = useId();
  const detailId = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const typeLabel = (type: string) => {
    const k = TYPE_KEYS.find((x) => x === type);
    return k ? t(`type.${k}`) : t("type.other");
  };
  const rows: { key: string; title: string; detail?: string; state: ViewState; step?: RunStep }[] = [
    ...steps.map((s) => ({ key: s.key, title: s.title ?? typeLabel(s.type), detail: s.detail, state: s.state as ViewState, step: s })),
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
          {rows.map((r, i) => {
            const line = LINE[r.state];
            const opens = expandable && r.step !== undefined;
            const isOpen = opens && open.has(r.key);
            const regionId = `${detailId}-${i}`;
            const heading = (
              <>
                {r.title}
                {r.state !== "done" && <span className="small muted"> · {t(`step.${r.state}`)}</span>}
              </>
            );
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
                {opens ? (
                  <button
                    type="button"
                    className="btn-g row"
                    aria-expanded={isOpen}
                    aria-controls={isOpen ? regionId : undefined}
                    onClick={() => toggle(r.key)}
                    style={{ fontWeight: r.state === "current" ? 600 : 500, gap: 4, padding: 0, textAlign: "start" }}
                  >
                    <Icon name="chevron" size={12} style={{ transform: isOpen ? "rotate(90deg)" : undefined, flex: "none" }} />
                    <span>{heading}</span>
                  </button>
                ) : (
                  <div style={{ fontWeight: r.state === "current" ? 600 : 500 }} className={r.state === "pending" ? "muted" : undefined}>
                    {heading}
                  </div>
                )}
                {r.detail && <div className="small muted">{r.detail}</div>}
                {isOpen && r.step && <StepDetail step={r.step} kind={typeLabel(r.step.type)} id={regionId} />}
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
