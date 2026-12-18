import { relayCodeOf } from "@dewee/core";
import { Chip, Icon, Skeleton, StateNotice } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { LoadError, NotReported } from "../../features/agents/ui";
import { CopyId } from "../../features/work/parts";
import { useLocale, useT } from "../../runtime";
import { withdraws } from "../../shared/held-read";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { RetryAction } from "../../shared/retry-action";
import { useDocumentTitle } from "../../shared/use-document-title";
import { auditMessages } from "./messages";
import { formatDuration, formatNumber, formatTraceTime, spanKeys, type TraceDetail, type TraceSpan } from "./trace";
import { useTrace } from "./use-trace";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row s13" style={{ gap: 12 }}>
      <dt className="sub" style={{ minWidth: 140 }}>
        {label}
      </dt>
      <dd style={{ margin: 0 }}>{children}</dd>
    </div>
  );
}

/**
 * A run the server reports without an end time: upstream then sends a duration of 0 for it and for
 * each of its steps still going, which is not a measured zero.
 */
function unfinished(trace: TraceDetail): boolean {
  return trace.endedAt === undefined;
}

/** The run's own facts. A field the server did not send reads as not reported; a zero is shown. */
function Facts({ trace }: { trace: TraceDetail }) {
  const t = useT(auditMessages);
  const locale = useLocale();
  const time = (d: Date | undefined) => (d ? formatTraceTime(d, locale) : <NotReported />);
  return (
    <dl className="col" style={{ gap: 8, margin: 0 }}>
      <Field label={t("trace.status")}>{trace.status ? <Chip tone="neutral">{trace.status}</Chip> : <NotReported />}</Field>
      {trace.stopReason && <Field label={t("trace.stopReason")}>{trace.stopReason}</Field>}
      <Field label={t("trace.started")}>{time(trace.startedAt)}</Field>
      <Field label={t("trace.ended")}>{time(trace.endedAt)}</Field>
      <Field label={t("trace.duration")}>
        {trace.durationMs === undefined ? (
          <NotReported />
        ) : unfinished(trace) && trace.durationMs === 0 ? (
          t("notFinished")
        ) : (
          formatDuration(trace.durationMs, locale)
        )}
      </Field>
      <Field label={t("trace.agent")}>{trace.agentId ? <CopyId value={trace.agentId} label={t("agentId")} /> : <NotReported />}</Field>
      <Field label={t("trace.channel")}>{trace.channel ?? <NotReported />}</Field>
      <Field label={t("trace.tokens")}>
        {trace.tokens ? (
          t("trace.tokensValue", { input: formatNumber(trace.tokens.input, locale), output: formatNumber(trace.tokens.output, locale) })
        ) : (
          <NotReported />
        )}
      </Field>
      <Field label={t("trace.cost")}>{trace.cost !== undefined ? formatNumber(trace.cost, locale) : <NotReported />}</Field>
      <Field label={t("trace.id")}>
        <CopyId value={trace.id} label={t("trace.id")} />
      </Field>
    </dl>
  );
}

/** What a step names beyond its type: the model, the tool and a policy hook's decision, as sent. */
function StepDetails({ span }: { span: TraceSpan }) {
  const t = useT(auditMessages);
  const model = [span.provider, span.model].filter(Boolean).join(" / ");
  const hook = span.hook ? [span.hook.event, span.hook.handlerType, span.hook.scope, span.hook.source].filter(Boolean).join(" · ") : "";
  const lines = [
    model && t("step.model", { value: model }),
    span.toolName && t("step.tool", { value: span.toolName }),
    hook && t("step.hook", { value: hook }),
    span.hook?.decision && t("step.decision", { value: span.hook.decision }),
  ].filter((l): l is string => Boolean(l));
  if (!lines.length) return <span className="muted">—</span>;
  return (
    <span className="col small" style={{ gap: 2 }}>
      {lines.map((l) => (
        <span key={l} style={{ overflowWrap: "anywhere" }}>
          {l}
        </span>
      ))}
    </span>
  );
}

/** The run's steps in the server's order, each indented under the step it ran within. */
function Steps({ spans, running }: { spans: TraceSpan[]; running: boolean }) {
  const t = useT(auditMessages);
  const locale = useLocale();
  const keys = spanKeys(spans);
  if (!spans.length) return <span className="small muted">{t("noSteps")}</span>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 720 }}>
        <thead>
          <tr>
            <th scope="col">{t("th.step")}</th>
            <th scope="col">{t("th.type")}</th>
            <th scope="col">{t("th.status")}</th>
            <th scope="col">{t("th.started")}</th>
            <th scope="col">{t("th.duration")}</th>
            <th scope="col">{t("th.details")}</th>
          </tr>
        </thead>
        <tbody>
          {spans.map((s, i) => (
            <tr key={keys[i]}>
              <td style={{ paddingInlineStart: 12 + Math.min(s.depth, 6) * 16, overflowWrap: "anywhere" }}>
                {s.name.trim() ? s.name : <span className="muted">{t("unnamedStep")}</span>}
              </td>
              <td className="mono small">{s.type || "—"}</td>
              <td>{s.status ? <Chip tone="neutral">{s.status}</Chip> : "—"}</td>
              <td className="mono small">{s.at ? formatTraceTime(s.at, locale) : s.time || "—"}</td>
              <td className="small">{running && s.durationMs === 0 ? t("notFinished") : formatDuration(s.durationMs, locale)}</td>
              <td>
                <StepDetails span={s} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A failed trace read. A member the Traces rule does not admit is told who can give access,
 * without a retry; a trace that is gone or not theirs says it isn't available. Every other
 * failure uses the shared notice.
 */
function TraceLoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useT(auditMessages);
  const tl = useT(laneMessages);
  const failure = useReadFailure(error);
  if (failure.kind === "denied" && relayCodeOf(error) !== "scope_required" && !failure.noAnswer) {
    return <StateNotice title={tl("deniedTitle")} body={t("traceDenied")} />;
  }
  return <LoadError error={error} onRetry={onRetry} notFoundBody={t("traceNotFound")} />;
}

/** A refresh failed for a passing reason: the trace stays, said to be possibly out of date. */
function StaleNote({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useT(auditMessages);
  const failure = useReadFailure(error);
  return (
    <div className="row wrap small muted" role="status">
      <span className="grow">{t("stale")}</span>
      {failure.retryable && <RetryAction failure={failure} error={error} onRetry={onRetry} className="btn btn-sm" />}
    </div>
  );
}

/**
 * The trace behind an Audit log row, at `/audit/{traceId}`. Only what the server sends is shown,
 * and only while it still lets this person open the trace: a refusal, `not_found` or the group
 * switched off on any read replaces the whole view, and nothing read before comes back after a
 * later passing failure.
 */
export function TraceView({ traceId }: { traceId: string }) {
  const t = useT(auditMessages);
  const { search } = useLocation();
  const trace = useTrace(traceId);
  // A withdrawing failure hides the trace at once; the read then drops it, so it stays hidden
  // through any later passing failure until the trace is read again.
  const withdrawn = trace.isError && (withdraws(trace.failure) || !trace.data);
  useDocumentTitle(trace.data && !withdrawn ? (trace.data.name ?? t("untitledRun")) : undefined);
  const back = <BackToLog search={search} />;
  if (trace.isPending)
    return (
      <>
        {back}
        <Skeleton lines={6} />
      </>
    );
  if (withdrawn || !trace.data)
    return (
      <>
        {back}
        <TraceLoadError error={trace.error} onRetry={() => void refetchPressed(trace)} />
      </>
    );
  const d = trace.data;
  return (
    <>
      {back}
      {trace.isRefetchError && <StaleNote error={trace.error} onRetry={() => void refetchPressed(trace)} />}
      <article className="col" style={{ gap: 16 }} aria-labelledby="ak-trace-title">
        <div className="col" style={{ gap: 4 }}>
          <div className="eyebrow">{t("traceEyebrow")}</div>
          <h2 id="ak-trace-title" className="h2" style={{ margin: 0, overflowWrap: "anywhere" }}>
            {d.name ?? t("untitledRun")}
          </h2>
        </div>
        <section className="card pad col" aria-label={t("traceDetails")}>
          <Facts trace={d} />
        </section>
        <section className="card pad col" aria-labelledby="ak-trace-steps">
          <b id="ak-trace-steps">
            {t("steps")}{" "}
            <span className="small muted">({d.spans.length === 1 ? t("stepsOne") : t("stepsCount", { count: d.spans.length })})</span>
          </b>
          <Steps spans={d.spans} running={unfinished(d)} />
          <span className="small muted row" style={{ gap: 6 }}>
            <Icon name="lock" size={12} />
            {t("traceRedacted")}
          </span>
        </section>
      </article>
    </>
  );
}

/** Back to the log, with the result filter the person came from. */
export function BackToLog({ search }: { search: string }) {
  const t = useT(auditMessages);
  return (
    <Link className="btn-g row" style={{ gap: 6, alignSelf: "flex-start" }} to={`/audit${search}`}>
      <Icon name="back" size={14} />
      {t("backToLog")}
    </Link>
  );
}
