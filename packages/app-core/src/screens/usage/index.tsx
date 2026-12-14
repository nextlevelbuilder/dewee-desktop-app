import { formatNumber, usageDaysRange } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import { type ReactNode, useId, useState } from "react";
import { type UsagePeriod, useQuotaUsage, useUsageSummary } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { LaneDemoBadge, LoadError, NotReported, StatCard } from "../../features/agents/ui";
import { capStatus, monthName, type QuotaLimits, type UsageSummary } from "../../features/agents/usage-model";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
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

/**
 * The period's numbers. The monthly cap from the limits is the current window's, so spend is
 * read against it only for the current month: last month or chosen days never say "Cap reached"
 * against today's cap. A cap the period's own summary carries is that period's.
 */
function Stats({ s: summary, current }: { s: UsageSummary; current: boolean }) {
  const t = useT(usageMessages);
  const locale = useLocale();
  const limits = useQuotaUsage();
  const s = { ...summary, cap: current ? capFor(summary, limits.data) : summary.cap };
  const n = (v: number | undefined): ReactNode => (v === undefined ? <NotReported /> : formatNumber(v, locale));
  const money = (v: number | undefined): ReactNode => (v === undefined ? <NotReported /> : formatMoney(v, s.currency, locale));
  const status = capStatus(s.spent, s.cap);
  const capLabel = { under: t("capUnder"), near: t("capNear"), reached: t("capReached") };
  return (
    <div className="ak-grid-stats">
      <StatCard label={t("acceptedTasks")} value={n(s.acceptedTasks)} />
      <StatCard label={t("costPerAccepted")} value={money(s.costPerAccepted)} />
      <StatCard
        label={current || s.cap !== undefined ? t("spentCap") : t("spent")}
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

/** Today as a UTC day (`YYYY-MM-DD`). */
const utcToday = () => new Date().toISOString().slice(0, 10);

/**
 * Period choice: this month, last month or chosen UTC days, each read again from the server.
 * Chosen days are both included; ones that name no range say so and read nothing.
 */
function PeriodPicker({ period, onChange }: { period: UsagePeriod; onChange: (p: UsagePeriod) => void }) {
  const t = useT(usageMessages);
  const { demo } = useRuntime();
  const id = useId();
  const choose = (kind: string) => {
    if (kind === "custom") {
      const today = utcToday();
      onChange({ kind: "custom", first: `${today.slice(0, 8)}01`, last: today });
    } else onChange({ kind: kind === "last-month" ? "last-month" : "this-month" });
  };
  return (
    <div className="col" style={{ gap: 4 }}>
      <label htmlFor={id} className="sr">
        {t("period")}
      </label>
      <select id={id} className="input" style={{ width: "auto" }} value={period.kind} onChange={(e) => choose(e.target.value)}>
        <option value="this-month">{t("thisMonth")}</option>
        <option value="last-month">{t("lastMonth")}</option>
        {/* The demo fixtures know only the two months, so they offer no chosen dates. */}
        {!demo && <option value="custom">{t("customDays")}</option>}
      </select>
      {period.kind === "custom" && (
        <fieldset className="row wrap" style={{ gap: 8, border: 0, padding: 0, margin: 0 }} aria-describedby={`${id}-utc`}>
          <legend className="sr">{t("customDays")}</legend>
          <label className="col small" style={{ gap: 2 }}>
            {t("rangeFrom")}
            <input type="date" className="input" value={period.first} onChange={(e) => onChange({ ...period, first: e.target.value })} />
          </label>
          <label className="col small" style={{ gap: 2 }}>
            {t("rangeTo")}
            <input type="date" className="input" value={period.last} onChange={(e) => onChange({ ...period, last: e.target.value })} />
          </label>
          <span id={`${id}-utc`} className="small muted" style={{ alignSelf: "flex-end" }}>
            {t("rangeUtc")}
          </span>
        </fieldset>
      )}
    </div>
  );
}

/** The period's figures, or why they are not shown: chosen days that name no range, or a range the server refused. */
function PeriodBody({ period, summary }: { period: UsagePeriod; summary: ReturnType<typeof useUsageSummary> }) {
  const t = useT(usageMessages);
  const failure = useReadFailure(summary.error);
  if (period.kind === "custom" && !usageDaysRange(period.first, period.last))
    return (
      <p className="small muted" role="status">
        {t("rangeInvalid")}
      </p>
    );
  if (summary.isPending) return <Skeleton lines={4} />;
  if (summary.isError) {
    // The Gateway judges the range (at most 366 days); its refusal is answered by other dates.
    if (period.kind === "custom" && failure.kind === "invalid")
      return (
        <p className="small" role="alert">
          {t("rangeRefused")}
        </p>
      );
    return <LoadError error={summary.error} onRetry={() => void refetchPressed(summary)} />;
  }
  return (
    <>
      <Stats s={summary.data} current={period.kind === "this-month"} />
      <SpendChart lines={summary.data.breakdown} currency={summary.data.currency} dataThrough={summary.data.dataThrough} />
      <LimitsCard />
    </>
  );
}

/** Board 28: spend against budget. Budget edits are a policy write and stay off in this build. */
export default function UsageScreen() {
  const t = useT(usageMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const [period, setPeriod] = useState<UsagePeriod>({ kind: "this-month" });
  const summary = useUsageSummary(period);
  // A month is named from the period start the server reports; chosen days are named by the picker.
  const month = period.kind !== "custom" && summary.data?.period ? monthName(summary.data.period, locale) : undefined;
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
          </div>
          <PeriodPicker period={period} onChange={setPeriod} />
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        <PeriodBody period={period} summary={summary} />
        {demo && <div className="small muted">{t("illustrative")}</div>}
      </main>
    </div>
  );
}
