import { formatTime } from "@dewee/core";
import { DemoBadge, StateNotice } from "@dewee/ui";
import { useMemo } from "react";
import { Link } from "react-router";
import { useDemoSamples } from "../../features/conversation/samples";
import { SamplesNotice } from "../../features/conversation/ui-helpers";
import { WidgetView } from "../../features/conversation/widgets/widget-view";
import { useLocale, useT } from "../../runtime";
import { catalogMessages } from "./messages";

// Build-time constant in the same expression as the import: stable builds drop the samples.
const loadCatalog = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? () => import("./demo-samples") : undefined;

/**
 * Message widget catalog (design board 19): every built-in widget rendered from typed
 * sample data through the same renderer messages use. Actions here are local samples.
 */
export default function WidgetsScreen() {
  const t = useT(catalogMessages);
  const locale = useLocale();
  const { samples: mod, status } = useDemoSamples("widget-catalog", loadCatalog);
  const samples = useMemo(() => mod?.catalogSamples(), [mod]);
  const snapshotAt = useMemo(() => mod?.catalogSnapshotAt(), [mod]);
  return (
    <main
      className="main"
      style={{ padding: "clamp(16px, 3vw, 28px) clamp(14px, 3vw, 34px)", display: "flex", flexDirection: "column", gap: 18 }}
    >
      <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
        <div className="grow">
          <div className="row" style={{ gap: 8 }}>
            <div className="eyebrow">{t("eyebrow")}</div>
            {samples && <DemoBadge label={t("sample")} title={t("sampleTitle")} />}
          </div>
          <h1 className="h1" style={{ marginTop: 6, marginBottom: 0, fontSize: "clamp(28px, 4vw, 38px)" }}>
            {t("titleA")} <span className="em">{t("titleEm")}</span>
            {t("titleB")}
          </h1>
        </div>
        <Link className="btn" to="/apps/sdk">
          {t("sdk")}
        </Link>
      </div>
      <div className="tile-band thin" aria-hidden="true" />
      <p className="sub" style={{ margin: "-6px 0 0", maxWidth: "80ch" }}>
        {t("intro")}
      </p>
      {samples ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 14 }}>
          {samples.map((w) => (
            <WidgetView key={w.kind} data={w} catalog />
          ))}
        </div>
      ) : status === "off" ? (
        <StateNotice title={t("unavailableTitle")} body={t("unavailableBody")} />
      ) : (
        <SamplesNotice status={status === "pending" ? "pending" : "error"} />
      )}
      <div className="card pad row wrap" style={{ gap: 16 }}>
        <b className="grow">{t("snapshotVsLive")}</b>
        <span className="s13 sub">{t("snapshotBody")}</span>
        <span className="pin">
          <span className="live" aria-hidden="true" />
          {t("livePinned")}
        </span>
        {snapshotAt !== undefined && <span className="pin">{t("snapshotAt", { time: formatTime(new Date(snapshotAt), locale) })}</span>}
      </div>
    </main>
  );
}
