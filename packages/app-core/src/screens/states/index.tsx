import { StateNotice } from "@dewee/ui";
import { Link } from "react-router";
import { PageHeader, SampleBadge } from "../../features/start/page-header";
import { useRuntime, useT } from "../../runtime";
import { statesMessages } from "./messages";
import { MoreStates } from "./more-states";
import { AccessRemovedCard, AgentFailedCard, EmptyCard, OfflineCard, PausedCard, SessionEndedCard } from "./state-cards";
import { ToastStack } from "./toasts";

/**
 * System states catalog (design board 30) plus the states the design did not draw.
 * It renders sample content, so it is shown only in the demo runtime.
 */
export default function StatesScreen() {
  const t = useT(statesMessages);
  const { demo } = useRuntime();
  return (
    <main className="main">
      <div className="st-page" style={{ gap: 18 }}>
        <PageHeader eyebrow={t("eyebrow")} title={t("title")} emphasis={t("titleEm")} badge={<SampleBadge />} />
        {!demo ? (
          <StateNotice
            title={t("previewOnly")}
            body={t("previewOnlyBody")}
            action={
              <Link className="btn" to="/">
                {t("backHome")}
              </Link>
            }
          />
        ) : (
          <>
            <p className="small muted" style={{ margin: 0 }}>
              {t("sampleNote")}
            </p>
            <div className="st-grid st-wide">
              <OfflineCard />
              <AccessRemovedCard />
              <SessionEndedCard />
              <AgentFailedCard />
              <PausedCard />
              <EmptyCard />
              <ToastStack />
            </div>
            <h2 className="h2">{t("more")}</h2>
            <MoreStates />
          </>
        )}
      </div>
    </main>
  );
}
