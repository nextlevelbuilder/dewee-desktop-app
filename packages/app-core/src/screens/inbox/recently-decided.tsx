import { Chip, Skeleton } from "@dewee/ui";
import { useId } from "react";
import type { Tone } from "../../features/work/board";
import { formatWhen } from "../../features/work/format";
import { canQuery, useDecidedApprovals } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { DecidedApproval } from "../../features/work/parse";
import { LoadError, TechDetails } from "../../features/work/parts";
import { useAvailability, useLocale, useT } from "../../runtime";
import { useRetryInPlace } from "../../shared/retry-action";
import { inboxMessages } from "./messages";

type OutcomeKey =
  | "outcome.approved"
  | "outcome.approved.running"
  | "outcome.approved.completed"
  | "outcome.approved.failed"
  | "outcome.approved.outcome_unknown"
  | "outcome.denied"
  | "outcome.expired";

/**
 * How an outcome reads: its label, a shape that says it without color (✓ approved, ✕ denied,
 * ⌛ ran out of time, … still running, ? result unknown, ! didn't finish) and a tone. The status
 * comes first, since the server reports a denied and an expired request alike as `stopped`; the
 * display state only says more about an approved one.
 */
function outcomeView(a: DecidedApproval): { key: OutcomeKey; mark: string; tone: Tone } {
  if (a.status === "denied") return { key: "outcome.denied", mark: "✕", tone: "bad" };
  if (a.status === "expired") return { key: "outcome.expired", mark: "⌛", tone: "neutral" };
  switch (a.followUp) {
    case "running":
      return { key: "outcome.approved.running", mark: "…", tone: "accent" };
    case "completed":
      return { key: "outcome.approved.completed", mark: "✓", tone: "ok" };
    case "failed":
      return { key: "outcome.approved.failed", mark: "!", tone: "bad" };
    case "outcome_unknown":
      return { key: "outcome.approved.outcome_unknown", mark: "?", tone: "warn" };
    default:
      return { key: "outcome.approved", mark: "✓", tone: "ok" };
  }
}

function OutcomeChip({ approval }: { approval: DecidedApproval }) {
  const t = useT(inboxMessages);
  const view = outcomeView(approval);
  return (
    <Chip tone={view.tone}>
      <span aria-hidden="true">{view.mark} </span>
      {t(view.key)}
    </Chip>
  );
}

function DecidedItem({ approval }: { approval: DecidedApproval }) {
  const t = useT(inboxMessages);
  const tw = useT(workMessages);
  const locale = useLocale();
  const titleId = useId();
  // The decider is shown generically: no name is served with an approval yet.
  const when =
    approval.status === "expired"
      ? approval.expiresAt
        ? t("expiredAt", { time: formatWhen(approval.expiresAt, locale) })
        : t("expiredUndecided")
      : approval.resolvedAt
        ? t("decidedByAt", { time: formatWhen(approval.resolvedAt, locale) })
        : t("decidedBy");
  return (
    <li>
      <article aria-labelledby={titleId} className="card pad col" style={{ gap: 6 }}>
        <div className="row wrap" style={{ gap: 10, alignItems: "center" }}>
          <OutcomeChip approval={approval} />
          <b id={titleId} className="grow" style={{ minWidth: 200 }}>
            {approval.summary || t("untitledRequest")}
          </b>
        </div>
        <div className="s13 muted">
          {[approval.workflow ? tw(`kind.${approval.workflow.kind}`) : null, when].filter(Boolean).join(" · ")}
        </div>
        {/* This read holds only the person's own requests, so the reason goes to the one who asked. */}
        {approval.decisionReason && (
          <p className="s13" style={{ margin: 0, overflowWrap: "anywhere" }}>
            {t("decisionReason", { reason: approval.decisionReason })}
          </p>
        )}
        <TechDetails
          rows={[
            { label: tw("idApproval"), value: approval.rowId ?? approval.id },
            { label: tw("idWorkflow"), value: approval.workflow?.workflowId },
            { label: tw("idRun"), value: approval.workflow?.runId },
            { label: t("idDisplayState"), value: approval.displayState || undefined },
            { label: t("idExecution"), value: approval.executionOutcome },
          ]}
        />
      </article>
    </li>
  );
}

/**
 * The person's own requests that are no longer waiting, under Waiting on others: approved, denied
 * or ran out of time, as the server says. Shown only where the server serves approvals, and read
 * only while this section shows.
 */
export function RecentlyDecided() {
  const t = useT(inboxMessages);
  const headingId = useId();
  const on = canQuery(useAvailability("approvals"));
  const decided = useDecidedApprovals(on);
  const shown = useRetryInPlace(decided);
  if (!on) return null;
  const items = decided.data ?? [];
  return (
    <section aria-labelledby={headingId} className="col" style={{ gap: 8, marginTop: 12 }}>
      <h2 id={headingId} style={{ font: "inherit", fontWeight: 600, margin: 0 }}>
        {t("recentTitle")}
      </h2>
      <p className="small muted" style={{ margin: 0 }}>
        {t("recentNote")}
      </p>
      {shown.failed ? (
        <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} />
      ) : decided.isPending ? (
        <Skeleton lines={2} />
      ) : items.length === 0 ? (
        <p className="s13 muted" style={{ margin: 0 }}>
          {t("recentEmpty")}
        </p>
      ) : (
        <ul aria-label={t("recentList")} className="col" style={{ gap: 8, listStyle: "none", margin: 0, padding: 0 }}>
          {items.map((a) => (
            <DecidedItem key={a.id} approval={a} />
          ))}
        </ul>
      )}
    </section>
  );
}
