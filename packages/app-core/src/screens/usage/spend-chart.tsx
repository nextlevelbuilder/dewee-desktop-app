import type { Locale } from "@dewee/core";
import { useId } from "react";
import { laneMessages } from "../../features/agents/messages";
import { formatMoney } from "../../features/agents/model";
import { type SpendLine, spendShares } from "../../features/agents/usage-model";
import { useLocale, useT } from "../../runtime";
import { usageMessages } from "./messages";

/** A UTC time as "12 Dec, 14:00" in the UI language; undefined when it is not a time. */
function formatThrough(value: string, locale: Locale): string | undefined {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(d);
}

/**
 * Horizontal bars of spend per consumer. The bars are decorative; each row
 * carries its name, amount and share as text, so nothing depends on the graphic.
 * An undefined breakdown means the server did not report one, which is not the
 * same as no spend. `dataThrough` says how fresh the numbers are; `null` means the
 * server has not computed this period yet, so an empty list is not "no spend".
 */
export function SpendChart({ lines, currency, dataThrough }: { lines?: SpendLine[]; currency?: string; dataThrough?: string | null }) {
  const t = useT(usageMessages);
  const tl = useT(laneMessages);
  const locale = useLocale();
  const titleId = useId();
  const through = dataThrough ? formatThrough(dataThrough, locale) : undefined;
  return (
    <section className="card pad col" aria-labelledby={titleId}>
      <b id={titleId} className="sr">
        {t("spendTitle")}
      </b>
      {through && <span className="small muted">{t("dataThrough", { time: through })}</span>}
      {!lines ? (
        <span className="small muted">{t("spendNotReported")}</span>
      ) : lines.length === 0 ? (
        <span className="small muted">{dataThrough === null ? t("notComputed") : t("spendEmpty")}</span>
      ) : (
        <ul aria-label={t("spendCaption")} className="col" style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {spendShares(lines).map((l) => (
            <li key={l.id} className="ak-spend-row s13">
              <span className={l.label ? "sub" : "sub muted"}>
                {l.label ?? (l.kind === "agent" ? tl("unnamedAgent") : tl("otherConsumer"))}
              </span>
              <span className="bar" aria-hidden="true">
                <span style={{ width: `${l.share}%`, background: l.kind === "devbox" ? "var(--bronze)" : "var(--accent)" }} />
              </span>
              <span className="mono" style={{ textAlign: "right" }}>
                {formatMoney(l.amount, currency, locale)}
                <span className="sr">, {t("shareOf", { pct: l.share })}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
