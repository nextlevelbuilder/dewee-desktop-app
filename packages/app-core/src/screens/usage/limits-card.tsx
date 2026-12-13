import { Skeleton } from "@dewee/ui";
import type { ReactNode } from "react";
import { useQuotaUsage } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { ActionsOff, NotReported, OffButton } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { RetryAction } from "../../shared/retry-action";
import { usageMessages } from "./messages";

/** The run origins the server names today, by their label; any other is shown as sent. */
const ORIGIN_LABELS: ReadonlyMap<string, "originInteractive" | "originProactive" | "originCron" | "originWorkflow" | "originEvent"> =
  new Map([
    ["interactive", "originInteractive"],
    ["proactive", "originProactive"],
    ["cron", "originCron"],
    ["workflow", "originWorkflow"],
    ["event", "originEvent"],
  ]);

/**
 * Budget caps from `quota.usage`. Editing is a policy write and stays off in
 * this build. A failure here is a quiet inline line: the page-level notice
 * stays the screen's only primary action. A monthly cap of `null` is the
 * server saying none is set, which is not the same as not reporting one.
 * A cap scoped to one run origin is its own row, labelled with that origin
 * (in label order), and never stands in for the workspace monthly cap.
 */
export function LimitsCard() {
  const t = useT(usageMessages);
  const locale = useLocale();
  const quota = useQuotaUsage();
  const failure = useReadFailure(quota.error);
  const q = quota.data;
  const money = (n: number | undefined): ReactNode => (n === undefined ? <NotReported /> : formatMoney(n, q?.currency, locale));
  const originLabel = (origin: string | null) => {
    const known = origin === null ? undefined : ORIGIN_LABELS.get(origin);
    if (known) return t(known);
    // An origin the app does not know is shown as sent, less control and direction characters,
    // which could hide or reorder the text around it.
    const shown = origin?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
    return shown ? t("originOther", { origin: shown }) : t("originUnknown");
  };
  const originRows = (q?.originCaps ?? [])
    .map((c, i) => ({ key: `${i}:${c.origin ?? ""}`, label: t("originMonthlyCap", { origin: originLabel(c.origin) }), cap: c.monthlyCap }))
    .sort((a, b) => a.label.localeCompare(b.label, locale));
  return (
    <section className="card pad col" aria-labelledby="ak-limits">
      <b id="ak-limits">{t("limits")}</b>
      {quota.isPending ? (
        <Skeleton lines={3} />
      ) : quota.isError && failure.kind === "denied" ? (
        // Spend caps are an owner-or-admin read: a refusal is an answer, not a failure to retry.
        <span className="small muted">{t("limitsAdminOnly")}</span>
      ) : quota.isError ? (
        <div className="row wrap small muted">
          <span className="grow">{t("limitsError")}</span>
          {failure.retryable && (
            <RetryAction failure={failure} error={quota.error} onRetry={() => void refetchPressed(quota)} className="btn btn-sm" />
          )}
        </div>
      ) : (
        <ActionsOff reason={t("editOff")}>
          {(describedBy) => (
            <div className="col" style={{ flexBasis: "100%" }}>
              {q?.monthlyCap === undefined && q?.perAgentDaily === undefined && (
                <span className="small muted">{t("limitsUnavailable")}</span>
              )}
              <div className="row s13">
                <span className="grow">{t("monthlyCap")}</span>
                <span className="mono">{q?.monthlyCap === null ? t("noMonthlyCap") : money(q?.monthlyCap)}</span>
                <OffButton className="btn btn-sm" describedBy={describedBy} label={`${t("edit")}: ${t("monthlyCap")}`}>
                  {t("edit")}
                </OffButton>
              </div>
              {originRows.map((r) => (
                <div key={r.key} className="row s13">
                  <span className="grow">{r.label}</span>
                  <span className="mono">{money(r.cap)}</span>
                </div>
              ))}
              <div className="row s13">
                <span className="grow">{t("perAgentDay")}</span>
                <span className="mono">{money(q?.perAgentDaily)}</span>
                <OffButton className="btn btn-sm" describedBy={describedBy} label={`${t("edit")}: ${t("perAgentDay")}`}>
                  {t("edit")}
                </OffButton>
              </div>
              {q?.atLimit && (
                <div className="row s13 wrap">
                  <span className="grow">{t("atLimit")}</span>
                  <span>{q.atLimit === "pause-agents" ? t("pauseAgents") : t("notifyOnly")}</span>
                </div>
              )}
            </div>
          )}
        </ActionsOff>
      )}
    </section>
  );
}
