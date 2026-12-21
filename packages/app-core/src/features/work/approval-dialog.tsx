import { type ApproveBlockedReason, DECISION_REASON_MAX, formatDateTime, formatVnd } from "@dewee/core";
import { Button, Chip, Dialog, Icon } from "@dewee/ui";
import { type ReactNode, useId, useRef, useState } from "react";
import { useLocale, useT } from "../../runtime";
import { ApprovalOutcome } from "./approval-outcome";
import { useApproveHeld } from "./approve-holds";
import { useIsPast } from "./clock";
import { type Decision, useApprovals, useDecision, useLastDecision, usePendingDecisions } from "./hooks";
import { workMessages } from "./messages";
import type { Approval } from "./parse";
import { GuardedButton, TechDetails } from "./parts";
import { useWorkSamples } from "./samples";

/**
 * Trusted approval detail. Shows the exact command and scope (or, for a workflow approval, which
 * has no command, the workflow step or publish it is about), asks for a named confirmation, then
 * waits for the server: nothing is shown as decided until Dewee confirms, and an unknown outcome
 * is re-checked, never resent.
 * `onClose` must be stable (useCallback) so focus is not reset while typing.
 */
export function ApprovalDialog({
  approval,
  onClose,
  returnAction,
}: {
  approval: Approval | null;
  onClose: () => void;
  /** Offered beside Close once the decision is answered, e.g. a way back to the conversation. */
  returnAction?: ReactNode;
}) {
  const t = useT(workMessages);
  return (
    <Dialog open={approval !== null} onClose={onClose} title={t("trustedTitle")}>
      {approval && <ApprovalFlow key={approval.id} approval={approval} onClose={onClose} returnAction={returnAction} />}
    </Dialog>
  );
}

type Step = "review" | "approve" | "deny";

/** Risk classes with a reviewed label; anything else gets a neutral one. */
const RISK_LABEL: Record<string, "risk.external_send"> = { external_send: "risk.external_send" };

function ApprovalFlow({ approval: opened, onClose, returnAction }: { approval: Approval; onClose: () => void; returnAction?: ReactNode }) {
  const t = useT(workMessages);
  // What the person reviews, and what a decision sends (its command hash), is this snapshot. It
  // follows the server's list only when they review again, so a command that changed since is
  // shown before they decide on it, never swapped in under a confirmation.
  const [approval, setApproval] = useState(opened);
  const locale = useLocale();
  const ctx = useWorkSamples()?.DEMO_APPROVAL_CONTEXT[approval.id];
  const [step, setStep] = useState<Step>("review");
  const [reason, setReason] = useState("");
  const reasonId = useId();
  const blockId = useId();
  const denyHintId = useId();
  const decision = useDecision();
  const list = useApprovals(false);
  // The server's own word first; this device's clock only stops a send it would refuse anyway.
  const pastLocally = useIsPast(approval.expiresAt);
  const expired = approval.expired || pastLocally;
  const agent = ctx?.agent ?? t("agent");
  // A workflow approval carries no command: the server's approve_allowed alone says whether it may
  // be approved, and the step or publish it is about is shown instead.
  const wf = approval.workflow;
  const typed = approval.approvalType ? { approvalType: approval.approvalType } : {};
  // Includes a decision sent from an earlier, closed dialog for this id.
  const pendingIds = usePendingDecisions();
  const busy = decision.isPending || pendingIds.has(approval.id);
  const last = useLastDecision(approval.id);
  const [dismissedAt, setDismissedAt] = useState(-1);
  const settled = last && last.at > dismissedAt ? last : undefined;
  // Dewee said an earlier approval of this request may already have run. This app never sends the
  // override that would approve it again, so once that answer is reviewed only Deny is offered.
  // The refusal is kept on the device (`approve-holds.ts`), so a reload or a switch back keeps it;
  // the local flag covers a device that cannot store it.
  const [approveHeldHere, setApproveHeld] = useState(false);
  const approveHeld = useApproveHeld(approval.id) || approveHeldHere;
  // Dewee refused this approve (without a cause this app can act on, or for a workflow reason it
  // named), so the same approve would be refused again: once that answer is reviewed, only Deny is
  // offered in this dialog for the command it was refused on, with the reason when one was named.
  // It is not kept on the device, since the answer does not say the refusal lasts; a later read
  // decides again, and a changed command is a new decision.
  const [refused, setRefused] = useState<{ hash: string; reason?: ApproveBlockedReason } | undefined>(undefined);
  const approveRefused = refused !== undefined && refused.hash === approval.commandHash;
  // Guards a second click landing before the pending state renders.
  const sending = useRef(false);
  const send = (d: Decision) => {
    if (sending.current || busy) return;
    if (d.kind === "approve" && (approveHeld || approveRefused)) return;
    // The expiry timer can trail the clock slightly; never send an approval past its expiry.
    if (d.kind === "approve" && (approval.expired || (approval.expiresAt && approval.expiresAt.getTime() <= Date.now()))) return;
    sending.current = true;
    decision.mutate(d);
  };
  const reviewAgain = () => {
    if (settled) setDismissedAt(settled.at);
    if (settled?.outcome.kind === "prior-unknown") setApproveHeld(true);
    if (settled?.variables.kind === "approve" && settled.outcome.kind === "refused" && settled.outcome.reason === "not-accepted") {
      setRefused({ hash: settled.variables.commandHash, reason: settled.outcome.workflowReason });
    }
    const latest = list.data?.find((a) => a.id === approval.id);
    if (latest) setApproval(latest);
    sending.current = false;
    decision.reset();
    setReason("");
    setStep("review");
  };
  // The workflow's named reason, from a refused approve or from the read, says why and what to do.
  const refusedFor = approveRefused ? refused.reason : undefined;
  const blockedFor = approval.canApprove ? undefined : approval.approveBlockedReason;
  const approveBlock = approveHeld
    ? t("approveOffPriorUnknown")
    : refusedFor
      ? t(`approveBlocked.${refusedFor}`)
      : approveRefused
        ? t("approveOffNotAccepted")
        : expired
          ? t("approveDisabledExpired")
          : !approval.command && !wf
            ? t("commandHidden")
            : blockedFor
              ? t(`approveBlocked.${blockedFor}`)
              : !approval.canApprove
                ? t("approveOffNotAllowed")
                : null;
  const riskKey = RISK_LABEL[approval.riskClass];
  // The server's rule for a reason: required to deny, at most DECISION_REASON_MAX characters once trimmed.
  const trimmedReason = reason.trim();
  const denyBlock =
    trimmedReason === ""
      ? t("addReason")
      : [...trimmedReason].length > DECISION_REASON_MAX
        ? t("reasonTooLong", { max: DECISION_REASON_MAX })
        : null;

  return (
    <div className="col drum-corner" style={{ gap: 14, padding: 20 }}>
      <div className="row" style={{ gap: 8 }}>
        <Button variant="ghost" small onClick={onClose} aria-label={t("close")}>
          <Icon name="close" size={16} />
        </Button>
        <Icon name="shield" size={18} />
        <span className="eyebrow grow">{t("trustedTitle")}</span>
        {approval.expiresAt && (
          <Chip tone={expired ? "bad" : "warn"}>
            {expired ? t("expired") : t("expires", { time: formatDateTime(approval.expiresAt, locale) })}
          </Chip>
        )}
      </div>
      <div className="small sub">{ctx ? t("onlyYou") : t("authorityCheck")}</div>
      <h2 className="h2" style={{ margin: 0 }}>
        {approval.summary}
      </h2>
      <dl className="col s13" style={{ gap: 6, margin: 0 }}>
        <Row label={t("requestKind")} value={wf ? t(`kind.${wf.kind}`) : undefined} />
        <Row label={t("agent")} value={ctx ? `${ctx.agent} · ${ctx.ref}` : undefined} />
        <Row label={t("room")} value={ctx ? `# ${ctx.room}` : undefined} />
        <Row label={t("amount")} value={ctx?.amountVnd !== undefined ? formatVnd(ctx.amountVnd) : undefined} />
        <Row label={t("folder")} value={approval.cwd} mono />
        <Row label={t("rule")} value={approval.rule} />
        <Row label={t("risk")} value={approval.riskClass ? (riskKey ? t(riskKey) : t("riskOther")) : undefined} />
        <Row label={t("workflowVersion")} value={wf?.version} />
        <Row label={t("workflowStep")} value={wf?.step} mono />
        <Row label={t("workflowStepCount")} value={wf?.stepCount} />
        <Row label={t("workflowSideEffects")} value={wf?.sideEffectSteps} mono />
        {/* A read-only request is one this person asked for; a decider's is named only by id, below. */}
        <Row label={t("requestedBy")} value={approval.canDecide ? undefined : t("requestedByYou")} />
        <Row label={wf ? t("workflowReason") : t("agentReason")} value={approval.requestReason} />
        <Row label={t("expectedEffects")} value={approval.expectedEffects} />
      </dl>
      {wf ? (
        <div className="col" style={{ gap: 4 }}>
          <span className="small muted">{t("workflowWhat")}</span>
          <p className="s13" style={{ margin: 0 }}>
            {t(`workflowEffect.${wf.kind}`)}
          </p>
        </div>
      ) : (
        <div className="col" style={{ gap: 4 }}>
          <span className="small muted">{t("command")}</span>
          {approval.command ? (
            <pre className="mono s13 card pad" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {approval.command}
            </pre>
          ) : (
            <p className="s13 sub" style={{ margin: 0 }}>
              {t("commandHidden")}
            </p>
          )}
        </div>
      )}
      <TechDetails
        rows={[
          { label: t("idApproval"), value: approval.id },
          { label: t("idAgent"), value: approval.agentId || wf?.requestedByAgentId },
          { label: t("idWorkflow"), value: wf?.workflowId },
          { label: t("idRun"), value: wf?.runId },
          { label: t("idRisk"), value: approval.riskClass },
          // A read-only request is this person's own, already shown above as "You".
          { label: t("idRequester"), value: approval.canDecide ? approval.requesterUserId : undefined },
        ]}
      />

      {busy ? (
        <div role="status" className="col" style={{ gap: 6 }} aria-busy="true">
          <Chip tone="warn">{t("pending")}</Chip>
          <span className="small muted">{t("pendingHint")}</span>
        </div>
      ) : settled ? (
        <ApprovalOutcome
          settled={settled}
          approvalId={approval.id}
          list={list}
          onClose={onClose}
          onReviewAgain={reviewAgain}
          returnAction={returnAction}
        />
      ) : !approval.canDecide ? (
        // Read only: this person asked for it, and an owner or admin of the workspace decides it.
        <section role="status" className="card pad col" aria-label={t("readOnlyTitle")}>
          <b>{t("readOnlyTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {expired ? t(wf ? "expiredNoteWorkflow" : "expiredNote") : t("readOnlyBody")}
          </p>
          <div className="row wrap">
            <Button onClick={onClose}>{t("close")}</Button>
            {returnAction}
          </div>
        </section>
      ) : step === "review" ? (
        <div className="col" style={{ gap: 6 }}>
          <div className="row wrap">
            <Button onClick={onClose}>{t("cancel")}</Button>
            <span className="grow" />
            <Button variant="danger" onClick={() => setStep("deny")}>
              {t("deny")}
            </Button>
            <GuardedButton variant="primary" blocked={approveBlock !== null} describedBy={blockId} onClick={() => setStep("approve")}>
              {t("approve")}
            </GuardedButton>
          </div>
          {approveBlock && (
            <span id={blockId} className="small muted">
              {approveBlock}
            </span>
          )}
        </div>
      ) : step === "approve" && expired ? (
        // The request expired while the person was confirming: say so instead of offering a send.
        <section role="status" className="card pad col" aria-label={t("expired")}>
          <p className="s13" style={{ margin: 0 }}>
            <Chip tone="bad">{t("expired")}</Chip> {t(wf ? "expiredNoteWorkflow" : "expiredNote")}
          </p>
          <div className="row wrap">
            <Button onClick={() => setStep("review")}>{t("back")}</Button>
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </section>
      ) : step === "approve" ? (
        <section className="card pad col" aria-label={t("confirmApproveTitle")}>
          <b>{t("confirmApproveTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {wf ? t(`confirmApproveBody.${wf.kind}`) : t("confirmApproveBody", { agent, folder: approval.cwd ?? t("workspaceFolder") })}
          </p>
          <div className="row wrap">
            <Button onClick={() => setStep("review")}>{t("back")}</Button>
            <Button
              variant="primary"
              onClick={() => send({ id: approval.id, rowId: approval.rowId, kind: "approve", commandHash: approval.commandHash, ...typed })}
            >
              {wf ? t("confirmApproveWorkflowBtn") : t("confirmApproveBtn")}
            </Button>
          </div>
        </section>
      ) : (
        <section className="card pad col" aria-label={t("confirmDenyTitle")}>
          <b>{t("confirmDenyTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {wf ? t(`confirmDenyBody.${wf.kind}`) : t("confirmDenyBody", { agent })}
          </p>
          <label className="field" htmlFor={reasonId}>
            {t("reason")}
            <textarea
              id={reasonId}
              className="input"
              rows={3}
              required
              maxLength={DECISION_REASON_MAX}
              placeholder={wf ? t("reasonPlaceholderWorkflow") : t("reasonPlaceholder")}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="row wrap">
            <Button onClick={() => setStep("review")}>{t("back")}</Button>
            <GuardedButton
              variant="danger"
              blocked={denyBlock !== null}
              describedBy={denyHintId}
              onClick={() =>
                send({
                  id: approval.id,
                  rowId: approval.rowId,
                  kind: "deny",
                  commandHash: approval.commandHash,
                  ...typed,
                  reason: trimmedReason,
                })
              }
            >
              {t("confirmDenyBtn")}
            </GuardedButton>
          </div>
          {denyBlock && (
            <span id={denyHintId} className="small muted">
              {denyBlock}
            </span>
          )}
        </section>
      )}
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: string | undefined; mono?: boolean }) {
  if (!value) return null;
  return (
    <div className="row" style={{ gap: 10, alignItems: "baseline" }}>
      <dt className="muted" style={{ minWidth: 110 }}>
        {label}
      </dt>
      <dd className={mono ? "mono" : undefined} style={{ margin: 0, overflowWrap: "anywhere" }}>
        {value}
      </dd>
    </div>
  );
}
