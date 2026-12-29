import { formatNumber, USAGE_MAX_DAYS, type UsageDaysRefusal, usageDaysRefusal } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import { type ReactNode, useEffect, useId, useState } from "react";
import { type UsagePeriod, useQuotaUsage, useUsageSummary } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { LaneDemoBadge, LoadError, NotReported, StatCard } from "../../features/agents/ui";
import { capStatus, monthName, type QuotaLimits, type UsageSummary } from "../../features/agents/usage-model";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { CapReachedNotice, LimitsCard } from "./limits-card";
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
  // A $0 cap has no share to be near or past: it allows no spend at all, and spend already
  // recorded (from before it was set) has reached it. A chip never wraps, so it stays short
  // enough for a narrow card and the rest is text beside it.
  const zeroSpent = s.cap === 0 && s.spent !== undefined && s.spent > 0;
  const zeroLabel = zeroSpent ? t("capReached") : t("capZero");
  const chip = s.cap === 0 ? <Chip tone="bad">{zeroLabel}</Chip> : status && <Chip tone={capTone[status]}>{capLabel[status]}</Chip>;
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
              {chip}
              {zeroSpent && <span>{t("capNoMore")}</span>}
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

/** How long chosen dates must stay unchanged before they are read: typing a year passes through years nobody means. */
const DATE_SETTLE_MS = 400;

/**
 * The period to read: a change of period kind at once, chosen dates once they have stayed the
 * same for `DATE_SETTLE_MS`, so a date being typed sends no request and shows no refusal.
 */
function useSettledPeriod(period: UsagePeriod): UsagePeriod {
  const [settled, setSettled] = useState(period);
  const immediate = period.kind !== "custom" || settled.kind !== "custom";
  if (immediate && settled !== period) setSettled(period);
  useEffect(() => {
    if (period.kind !== "custom") return;
    const id = setTimeout(() => setSettled(period), DATE_SETTLE_MS);
    return () => clearTimeout(id);
  }, [period]);
  return immediate ? period : settled;
}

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
            <input
              type="date"
              className="input"
              value={period.first}
              max={period.last || undefined}
              onChange={(e) => onChange({ ...period, first: e.target.value })}
            />
          </label>
          <label className="col small" style={{ gap: 2 }}>
            {t("rangeTo")}
            <input
              type="date"
              className="input"
              value={period.last}
              min={period.first || undefined}
              onChange={(e) => onChange({ ...period, last: e.target.value })}
            />
          </label>
          <span id={`${id}-utc`} className="small muted" style={{ alignSelf: "flex-end" }}>
            {t("rangeUtc")}
          </span>
        </fieldset>
      )}
    </div>
  );
}

const refusalCopy: Record<UsageDaysRefusal, "rangeIncomplete" | "rangeInvalid" | "rangeTooLong"> = {
  incomplete: "rangeIncomplete",
  reversed: "rangeInvalid",
  "too-long": "rangeTooLong",
};

/**
 * The period's figures, or why they are not shown: chosen days that name no range the Gateway
 * reads (nothing is sent), or a range it refused anyway. Both are answered by other dates, not a
 * retry, so the limits, which do not depend on the period, stay shown beside them. A failed read
 * of any other kind keeps the page notice as the screen's only primary action.
 */
function PeriodBody({ period, summary }: { period: UsagePeriod; summary: ReturnType<typeof useUsageSummary> }) {
  const t = useT(usageMessages);
  const failure = useReadFailure(summary.error);
  const days = String(USAGE_MAX_DAYS);
  const refusal = period.kind === "custom" ? usageDaysRefusal(period.first, period.last) : undefined;
  if (refusal)
    return (
      <>
        <p className="small muted" role="status">
          {t(refusalCopy[refusal], { days })}
        </p>
        <LimitsCard />
      </>
    );
  if (summary.isPending) return <Skeleton lines={4} />;
  if (summary.isError) {
    // The range already meets the Gateway's rule checked above, so its refusal names no rule.
    if (period.kind === "custom" && failure.kind === "invalid")
      return (
        <>
          <p className="small" role="alert">
            {t("rangeRefused")}
          </p>
          <LimitsCard />
        </>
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

/** Board 28: spend against budget. Cap edits are a policy write the server serves to owners and admins. */
export default function UsageScreen() {
  const t = useT(usageMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const [period, setPeriod] = useState<UsagePeriod>({ kind: "this-month" });
  const settled = useSettledPeriod(period);
  const summary = useUsageSummary(settled);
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
            {/* The pricing line the owner chose: it names no price, so it never goes stale. */}
            <p className="small muted" style={{ marginTop: 4 }}>
              {t("licenseLine")}
            </p>
          </div>
          <PeriodPicker period={period} onChange={setPeriod} />
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        <CapReachedNotice />
        <PeriodBody period={settled} summary={summary} />
        {demo && <div className="small muted">{t("illustrative")}</div>}
      </main>
    </div>
  );
}
