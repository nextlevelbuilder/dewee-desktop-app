import { formatTime, formatVnd } from "@dewee/core";
import { Button, Chip, Dialog, Icon } from "@dewee/ui";
import { useId, useState } from "react";
import { useLocale, useT } from "../../runtime";
import { useApprovals, useDecision, usePendingDecisions } from "./hooks";
import { workMessages } from "./messages";
import type { Approval } from "./parse";
import { TechDetails } from "./parts";
import { useWorkSamples } from "./samples";

/**
 * Trusted approval detail. Shows the exact command and scope, asks for a named
 * confirmation, then waits for the server: nothing is shown as decided until
 * Dewee confirms, and an unknown outcome is re-checked, never resent.
 * `onClose` must be stable (useCallback) so focus is not reset while typing.
 */
export function ApprovalDialog({ approval, onClose }: { approval: Approval | null; onClose: () => void }) {
  const t = useT(workMessages);
  return (
    <Dialog open={approval !== null} onClose={onClose} title={t("trustedTitle")}>
      {approval && <ApprovalFlow key={approval.id} approval={approval} onClose={onClose} />}
    </Dialog>
  );
}

type Step = "review" | "approve" | "deny";

const OUTCOME_CHIP = {
  stale: { tone: "neutral", label: "status.stale" },
  refused: { tone: "bad", label: "status.blocked" },
  "prior-unknown": { tone: "warn", label: "status.outcome-unknown" },
} as const;

function ApprovalFlow({ approval, onClose }: { approval: Approval; onClose: () => void }) {
  const t = useT(workMessages);
  const locale = useLocale();
  const ctx = useWorkSamples()?.DEMO_APPROVAL_CONTEXT[approval.id];
  const [step, setStep] = useState<Step>("review");
  const [reason, setReason] = useState("");
  const reasonId = useId();
  const decision = useDecision();
  const list = useApprovals(false);
  const expired = !!approval.expiresAt && approval.expiresAt.getTime() < Date.now();
  const agent = ctx?.agent ?? t("agent");
  const outcome = decision.data;
  // A decision sent from an earlier, closed dialog is still in flight for this id.
  const pendingElsewhere = usePendingDecisions().has(approval.id);
  const busy = decision.isPending || pendingElsewhere;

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
            {expired ? t("expired") : t("expires", { time: formatTime(approval.expiresAt, locale) })}
          </Chip>
        )}
      </div>
      <div className="small sub">{ctx ? t("onlyYou") : t("authorityCheck")}</div>
      <h2 className="h2" style={{ margin: 0 }}>
        {approval.summary}
      </h2>
      <dl className="col s13" style={{ gap: 6, margin: 0 }}>
        <Row label={t("agent")} value={ctx ? `${ctx.agent} · ${ctx.ref}` : undefined} />
        <Row label={t("room")} value={ctx ? `# ${ctx.room}` : undefined} />
        <Row label={t("amount")} value={ctx?.amountVnd !== undefined ? formatVnd(ctx.amountVnd) : undefined} />
        <Row label={t("folder")} value={approval.cwd} mono />
        <Row label={t("rule")} value={approval.rule} />
        <Row label={t("risk")} value={approval.riskClass.replaceAll("_", " ")} />
      </dl>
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
      <TechDetails
        rows={[
          { label: t("idApproval"), value: approval.id },
          { label: t("idAgent"), value: approval.agentId },
        ]}
      />

      {outcome ? (
        <div role="status" className="col" style={{ gap: 10 }}>
          {outcome.kind === "confirmed" ? (
            <Chip tone={step === "deny" ? "neutral" : "ok"}>{step === "deny" ? t("outcome.denied") : t("outcome.approved")}</Chip>
          ) : outcome.kind === "unknown" ? (
            <p className="s13" style={{ margin: 0 }}>
              <Chip tone="warn">{t("status.outcome-unknown")}</Chip>{" "}
              {list.isFetching ? (
                t("checking")
              ) : list.isError ? (
                <>
                  {t("outcome.recheckFailed")}{" "}
                  <Button small onClick={() => list.refetch()}>
                    {t("checkAgain")}
                  </Button>
                </>
              ) : (
                <>
                  {t("outcome.unknown")}{" "}
                  {list.data?.some((a) => a.id === approval.id) ? t("outcome.stillPending") : t("outcome.notPending")}
                </>
              )}
            </p>
          ) : (
            <p className="s13" style={{ margin: 0 }}>
              <Chip tone={OUTCOME_CHIP[outcome.kind].tone}>{t(OUTCOME_CHIP[outcome.kind].label)}</Chip> {t(`outcome.${outcome.kind}`)}
            </p>
          )}
          <div className="row">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </div>
      ) : busy ? (
        <div role="status" className="col" style={{ gap: 6 }} aria-busy="true">
          <Chip tone="warn">{t("pending")}</Chip>
          <span className="small muted">{t("pendingHint")}</span>
        </div>
      ) : step === "review" ? (
        <div className="row wrap">
          <Button onClick={onClose}>{t("cancel")}</Button>
          <span className="grow" />
          <Button variant="danger" onClick={() => setStep("deny")}>
            {t("deny")}
          </Button>
          <Button variant="primary" disabled={!approval.canApprove || expired} onClick={() => setStep("approve")}>
            {t("approve")}
          </Button>
          {expired && <span className="small muted">{t("approveDisabledExpired")}</span>}
        </div>
      ) : step === "approve" ? (
        <section className="card pad col" aria-label={t("confirmApproveTitle")}>
          <b>{t("confirmApproveTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {t("confirmApproveBody", { agent, folder: approval.cwd ?? t("workspaceFolder") })}
          </p>
          <div className="row wrap">
            <Button onClick={() => setStep("review")}>{t("back")}</Button>
            <Button variant="primary" onClick={() => decision.mutate({ id: approval.id, kind: "approve" })}>
              {t("confirmApproveBtn")}
            </Button>
          </div>
        </section>
      ) : (
        <section className="card pad col" aria-label={t("confirmDenyTitle")}>
          <b>{t("confirmDenyTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {t("confirmDenyBody", { agent })}
          </p>
          <label className="field" htmlFor={reasonId}>
            {t("reason")}
            <textarea
              id={reasonId}
              className="input"
              rows={3}
              required
              maxLength={2000}
              placeholder={t("reasonPlaceholder")}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="row wrap">
            <Button onClick={() => setStep("review")}>{t("back")}</Button>
            <Button
              variant="danger"
              disabled={reason.trim() === ""}
              onClick={() => decision.mutate({ id: approval.id, kind: "deny", reason: reason.trim() })}
            >
              {t("confirmDenyBtn")}
            </Button>
          </div>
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
