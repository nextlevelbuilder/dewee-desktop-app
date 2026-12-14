import { formatNumber } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import { type ReactNode, useId, useState } from "react";
import { type UsagePeriod, useQuotaUsage, useUsageSummary } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { LaneDemoBadge, LoadError, NotReported, StatCard } from "../../features/agents/ui";
import { capStatus, monthName, type QuotaLimits, type UsageSummary } from "../../features/agents/usage-model";
import { useLocale, useRuntime, useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { LimitsCard } from "./limits-card";
import { usageMessages } from "./messages";
import { SettingsNav } from "./settings-nav";
import { SpendChart } from "./spend-chart";

const capTone = { under: "ok", near: "warn", reached: "bad" } as const;

/**
 * The cap to read spend against: the summary's own, else the monthly cap from the limits read
 * when it is in the same currency (a cap in another currency is never compared with spend).
 */
function capFor(s: UsageSummary, limits: QuotaLimits | undefined): number | undefined {
  if (s.cap !== undefined) return s.cap;
  const cap = limits?.monthlyCap;
  if (typeof cap !== "number") return undefined;
  return limits?.currency && s.currency && limits.currency.toUpperCase() === s.currency.toUpperCase() ? cap : undefined;
}

function Stats({ s: summary }: { s: UsageSummary }) {
  const t = useT(usageMessages);
  const locale = useLocale();
  const limits = useQuotaUsage();
  const s = { ...summary, cap: capFor(summary, limits.data) };
  const n = (v: number | undefined): ReactNode => (v === undefined ? <NotReported /> : formatNumber(v, locale));
  const money = (v: number | undefined): ReactNode => (v === undefined ? <NotReported /> : formatMoney(v, s.currency, locale));
  const status = capStatus(s.spent, s.cap);
  const capLabel = { under: t("capUnder"), near: t("capNear"), reached: t("capReached") };
  return (
    <div className="ak-grid-stats">
      <StatCard label={t("acceptedTasks")} value={n(s.acceptedTasks)} />
      <StatCard label={t("costPerAccepted")} value={money(s.costPerAccepted)} />
      <StatCard
        label={t("spentCap")}
        value={money(s.spent)}
        note={
          s.cap !== undefined && (
            <span className="row wrap" style={{ gap: 6 }}>
              {t("ofCap", { cap: formatMoney(s.cap, s.currency, locale) })}
              {status && <Chip tone={capTone[status]}>{capLabel[status]}</Chip>}
            </span>
          )
        }
      />
      <StatCard label={t("failed")} value={n(s.failedOrRetried)} />
    </div>
  );
}

/**
 * Period choice. Only the demo fixtures accept a period today, so a real
 * server shows the current period as text with the reason, not a dead control.
 */
function PeriodPicker({ period, month, onChange }: { period: UsagePeriod; month?: string; onChange: (p: UsagePeriod) => void }) {
  const t = useT(usageMessages);
  const { demo } = useRuntime();
  const id = useId();
  if (!demo)
    return (
      <div className="col" style={{ gap: 4 }}>
        <span className="s13">
          <span className="sub">{t("period")}: </span>
          {month ?? t("currentPeriod")}
        </span>
        <span className="small muted">{t("periodOff")}</span>
      </div>
    );
  return (
    <div className="col" style={{ gap: 4 }}>
      <label htmlFor={id} className="sr">
        {t("period")}
      </label>
      <select
        id={id}
        className="input"
        style={{ width: "auto" }}
        value={period}
        onChange={(e) => onChange(e.target.value === "last-month" ? "last-month" : "this-month")}
      >
        <option value="this-month">{t("thisMonth")}</option>
        <option value="last-month">{t("lastMonth")}</option>
      </select>
    </div>
  );
}

/** Board 28: spend against budget. Budget edits are a policy write and stay off in this build. */
export default function UsageScreen() {
  const t = useT(usageMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const [period, setPeriod] = useState<UsagePeriod>("this-month");
  const summary = useUsageSummary(period);
  const month = summary.data?.period ? monthName(summary.data.period, locale) : undefined;
  return (
    <div className="ak-screen">
      <SettingsNav />
      <main className="main ak-page">
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
          <div className="ak-title">
            <div className="row" style={{ gap: 8 }}>
              <div className="eyebrow">{month ? t("eyebrowMonth", { month }) : t("eyebrow")}</div>
              {demo && <LaneDemoBadge />}
            </div>
            <h1 className="h1" style={{ marginTop: 6 }}>
              {t("title")}
            </h1>
            {/* The pricing line the owner chose: it names no price, so it never goes stale. */}
            <p className="small muted" style={{ marginTop: 4 }}>
              {t("licenseLine")}
            </p>
          </div>
          <PeriodPicker period={period} month={month} onChange={setPeriod} />
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {summary.isPending ? (
          <Skeleton lines={4} />
        ) : summary.isError ? (
          <LoadError error={summary.error} onRetry={() => void refetchPressed(summary)} />
        ) : (
          <>
            <Stats s={summary.data} />
            <SpendChart lines={summary.data.breakdown} currency={summary.data.currency} dataThrough={summary.data.dataThrough} />
            <LimitsCard />
          </>
        )}
        {demo && <div className="small muted">{t("illustrative")}</div>}
      </main>
    </div>
  );
}
