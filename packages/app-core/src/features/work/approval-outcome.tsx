import { isWorkflowApprovalType } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import type { ReactNode } from "react";
import { useT } from "../../runtime";
import type { Decision, Settled, useApprovals } from "./hooks";
import { workMessages } from "./messages";
import type { SideEffectOutcome } from "./outcome";
import { SignInAgain } from "./parts";
import { Recheck } from "./recheck";

const OUTCOME_CHIP = {
  stale: { tone: "neutral", label: "status.stale" },
  refused: { tone: "bad", label: "status.blocked" },
  "not-sent": { tone: "neutral", label: "status.not-sent" },
  "prior-unknown": { tone: "warn", label: "status.outcome-unknown" },
  paused: { tone: "warn", label: "status.paused" },
  "signed-out": { tone: "warn", label: "status.signed-out" },
} as const;

/**
 * The server's answer to a decision, from this dialog or an earlier one for the
 * same request. When the answer is not a confirmation and a re-check shows the
 * request still waiting, the person may explicitly review it again (for example,
 * to deny after a refused approval); nothing is resent for them.
 */
export function ApprovalOutcome({
  settled,
  approvalId,
  list,
  onClose,
  onReviewAgain,
  returnAction,
}: {
  settled: Settled<Decision, SideEffectOutcome>;
  approvalId: string;
  list: ReturnType<typeof useApprovals>;
  onClose: () => void;
  onReviewAgain: () => void;
  returnAction?: ReactNode;
}) {
  const t = useT(workMessages);
  const { outcome, variables } = settled;
  const stillPending = list.data?.some((a) => a.id === approvalId) ?? false;
  // Any answer other than a confirmation leaves a still-waiting request decidable once re-checked.
  const canReviewAgain = outcome.kind !== "confirmed" && list.fetchStatus === "idle" && !list.isError && stillPending;
  // Not found with no reason given, yet the re-checked list still shows it waiting: the server
  // applied nothing, so this is not an out-of-date request and says so.
  const notRecorded = outcome.kind === "stale" && !outcome.reason && canReviewAgain;
  // Not accepted (with or without a workflow reason), yet the re-checked list no longer shows it
  // waiting: it was decided, expired or withdrawn meanwhile, so it is explained as out of date and
  // no next decision is offered.
  const goneAfterRefusal =
    outcome.kind === "refused" &&
    outcome.reason === "not-accepted" &&
    list.data !== undefined &&
    list.fetchStatus === "idle" &&
    !list.isError &&
    !stillPending;
  return (
    <div role="status" className="col" style={{ gap: 10 }}>
      {outcome.kind === "confirmed" ? (
        <Chip tone={variables.kind === "deny" ? "neutral" : "ok"}>
          {variables.kind === "deny"
            ? t("outcome.denied")
            : isWorkflowApprovalType(variables.approvalType)
              ? t("outcome.approvedWorkflow")
              : t("outcome.approved")}
        </Chip>
      ) : outcome.kind === "unknown" ? (
        <p className="s13" style={{ margin: 0 }}>
          <Chip tone="warn">{t("status.outcome-unknown")}</Chip>{" "}
          <Recheck query={list}>
            {outcome.notApplied ? t("outcome.notApplied") : t("outcome.unknown")}{" "}
            {stillPending ? t("outcome.stillPending") : t("outcome.notPending")}
          </Recheck>
        </p>
      ) : goneAfterRefusal ? (
        <p className="s13" style={{ margin: 0 }}>
          <Chip tone={OUTCOME_CHIP.stale.tone}>{t(OUTCOME_CHIP.stale.label)}</Chip> {t("outcome.stale")}
        </p>
      ) : notRecorded ? (
        <p className="s13" style={{ margin: 0 }}>
          <Chip tone="warn">{t("status.not-recorded")}</Chip> {t("outcome.notRecorded")}
        </p>
      ) : (
        <p className="s13" style={{ margin: 0 }}>
          <Chip tone={OUTCOME_CHIP[outcome.kind].tone}>{t(OUTCOME_CHIP[outcome.kind].label)}</Chip> {t(`outcome.${outcome.kind}`)}
          {outcome.kind === "refused" &&
            (outcome.workflowReason ? (
              // The workflow named why: its copy says the reason and the one next action.
              <> {t(`refusedWhy.${outcome.workflowReason}`)}</>
            ) : (
              <>
                {" "}
                {t(`refusedWhy.${outcome.reason}`)}
                {outcome.reason === "not-accepted" && <> {t(`notAcceptedNext.${variables.kind}`)}</>}
              </>
            ))}
          {outcome.kind === "stale" && outcome.reason && <> {t(`staleWhy.${outcome.reason}`)}</>}
        </p>
      )}
      <div className="row">
        <Button onClick={onClose}>{t("close")}</Button>
        {canReviewAgain && <Button onClick={onReviewAgain}>{t("reviewAgain")}</Button>}
        {outcome.kind === "signed-out" && <SignInAgain />}
        {returnAction}
      </div>
    </div>
  );
}
