import { Icon, Skeleton, StateNotice } from "@dewee/ui";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff, LaneDemoBadge, OffButton } from "../../features/agents/ui";
import { useRuntime, useT } from "../../runtime";
import { AddDocumentDialog, ConnectDriveDialog } from "./dialogs";
import { knowledgeMessages } from "./messages";
import { SourceTable } from "./source-table";
import { filterSources, parseSourceFilter, SOURCE_FILTERS } from "./sources";

/**
 * Board 13. No knowledge method is allowlisted yet, so a real runtime explains
 * that the server does not offer Knowledge; the source table is demo-only.
 */
export default function KnowledgeScreen() {
  const t = useT(knowledgeMessages);
  const tl = useT(laneMessages);
  const { demo } = useRuntime();
  const [params] = useSearchParams();
  const filter = parseSourceFilter(params.get("source"));
  const [dialog, setDialog] = useState<"doc" | "drive" | null>(null);
  const { samples, pending } = useDemoSamples();
  const sources = samples ? filterSources(samples.demoKnowledgeSources, filter) : [];
  // Outside demo the actions are switched off: focusable with their reason, and no handler attached.
  const actions = demo ? (
    <div className="row wrap">
      <button type="button" className="btn" onClick={() => setDialog("drive")}>
        {t("connectDrive")}
      </button>
      <button type="button" className="btn-p" onClick={() => setDialog("doc")}>
        {t("addDocument")}
      </button>
    </div>
  ) : (
    <ActionsOff reason={t("actionsOff")}>
      {(describedBy) => (
        <>
          <OffButton describedBy={describedBy}>{t("connectDrive")}</OffButton>
          <OffButton className="btn-p" describedBy={describedBy}>
            {t("addDocument")}
          </OffButton>
        </>
      )}
    </ActionsOff>
  );
  return (
    <div className="ak-screen">
      <nav className="side ak-side" aria-label={t("filters")}>
        <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
          {t("filters")}
        </div>
        {SOURCE_FILTERS.map((f) => (
          <Link
            key={f}
            className={f === filter ? "list-i on" : "list-i"}
            to={f === "all" ? "/knowledge" : `/knowledge?source=${f}`}
            aria-current={f === filter ? "page" : undefined}
          >
            <Icon name={f === "private" ? "lock" : "knowledge"} size={16} />
            {t(f)}
          </Link>
        ))}
      </nav>
      <main className="main ak-page">
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
          <div className="ak-title">
            <div className="row" style={{ gap: 8 }}>
              <div className="eyebrow">{t("eyebrow")}</div>
              {demo && <LaneDemoBadge />}
            </div>
            <h1 className="h1" style={{ marginTop: 6 }}>
              {t("titleA")}
              <span className="em">{t("titleEm")}</span>
              {t("titleB")}
            </h1>
          </div>
          {actions}
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {pending ? (
          <Skeleton lines={5} />
        ) : !samples ? (
          <StateNotice
            title={tl("unavailableTitle")}
            body={t("unavailableBody")}
            action={
              <Link className="btn" to="/">
                {tl("backHome")}
              </Link>
            }
          />
        ) : sources.length === 0 ? (
          <StateNotice
            title={t("emptyTitle")}
            body={t("emptyBody")}
            action={
              <button type="button" className="btn-p" onClick={() => setDialog("doc")}>
                {t("addDocument")}
              </button>
            }
          />
        ) : (
          <SourceTable sources={sources} />
        )}
        <div className="card pad row wrap drum-corner" style={{ background: "var(--paper-2)" }}>
          <span className="grow s13 sub">{t("principle")}</span>
          <span className="sign" style={{ fontSize: 24 }} aria-hidden="true">
            {t("sign")}
          </span>
        </div>
      </main>
      <AddDocumentDialog open={dialog === "doc"} onClose={() => setDialog(null)} />
      <ConnectDriveDialog open={dialog === "drive"} onClose={() => setDialog(null)} />
    </div>
  );
}
