import { formatTime } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useT } from "../../runtime";
import { statesReferenceMessages } from "./reference-messages";
import { sampleTime as at } from "./state-cards";

type Tone = "warn" | "bad" | "neutral" | "accent";

function StateRow({ tone, chip, title, body, action }: { tone: Tone; chip: string; title: string; body: string; action?: ReactNode }) {
  return (
    <div className="card pad col">
      <div className="row wrap">
        <Chip tone={tone}>{chip}</Chip>
        <b>{title}</b>
      </div>
      <div className="s13 sub">{body}</div>
      {action && <div className="row">{action}</div>}
    </div>
  );
}

/** States the design did not draw: loading, old server, rate limit, maintenance, degraded, stale. */
export function MoreStates() {
  const t = useT(statesReferenceMessages);
  const locale = useLocale();
  return (
    <div className="st-grid st-wide">
      <div className="card pad col" aria-busy="true">
        <div className="row">
          <Chip tone="neutral">{t("loading")}</Chip>
        </div>
        <Skeleton lines={3} />
        <div className="small muted">{t("loadingBody")}</div>
      </div>
      <StateRow
        tone="warn"
        chip={t("versionChip")}
        title={t("versionTitle")}
        body={t("versionBody")}
        action={
          <Link className="btn" to="/settings">
            {t("versionAction")}
          </Link>
        }
      />
      <StateRow tone="warn" chip={t("rateChip")} title={t("rateTitle")} body={t("rateBody", { n: 20 })} />
      <StateRow
        tone="neutral"
        chip={t("maintenanceChip")}
        title={t("maintenanceTitle")}
        body={t("maintenanceBody", { time: formatTime(at(22, 30), locale) })}
      />
      <StateRow
        tone="warn"
        chip={t("degradedChip")}
        title={t("degradedTitle")}
        body={t("degradedBody", { time: formatTime(at(9, 42), locale) })}
        action={
          <Link className="btn" to="/agents">
            {t("checkStatus")}
          </Link>
        }
      />
      <StateRow
        tone="accent"
        chip={t("staleChip")}
        title={t("staleTitle")}
        body={t("staleBody", { time: formatTime(at(11, 15), locale) })}
        action={
          <Link className="btn-p" to="/tasks">
            {t("reload")}
          </Link>
        }
      />
    </div>
  );
}
