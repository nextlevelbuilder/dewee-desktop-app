import { Skeleton } from "@dewee/ui";
import { useQuotaUsage } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { ActionsOff, LoadError } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { usageMessages } from "./messages";

/** Budget caps from `quota.usage`. Editing is a policy write and stays off in this build. */
export function LimitsCard() {
  const t = useT(usageMessages);
  const locale = useLocale();
  const quota = useQuotaUsage();
  const q = quota.data;
  const money = (n: number | undefined) => (n === undefined ? t("notReported") : formatMoney(n, q?.currency ?? "VND", locale));
  return (
    <section className="card pad col" aria-labelledby="ak-limits">
      <b id="ak-limits">{t("limits")}</b>
      {quota.isPending ? (
        <Skeleton lines={3} />
      ) : quota.isError ? (
        <LoadError error={quota.error} onRetry={() => void quota.refetch()} />
      ) : (
        <ActionsOff reason={t("editOff")}>
          {(describedBy) => (
            <div className="col" style={{ flexBasis: "100%" }}>
              {q?.monthlyCap === undefined && q?.perAgentDaily === undefined && (
                <span className="small muted">{t("limitsUnavailable")}</span>
              )}
              <div className="row s13">
                <span className="grow">{t("monthlyCap")}</span>
                <span className="mono">{money(q?.monthlyCap)}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled
                  aria-describedby={describedBy}
                  aria-label={`${t("edit")}: ${t("monthlyCap")}`}
                >
                  {t("edit")}
                </button>
              </div>
              <div className="row s13">
                <span className="grow">{t("perAgentDay")}</span>
                <span className="mono">{money(q?.perAgentDaily)}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled
                  aria-describedby={describedBy}
                  aria-label={`${t("edit")}: ${t("perAgentDay")}`}
                >
                  {t("edit")}
                </button>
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
