import { useT } from "../../runtime";
import { MoreStates } from "./more-states";
import { statesReferenceMessages } from "./reference-messages";
import { AccessRemovedCard, AgentFailedCard, EmptyCard, OfflineCard, PausedCard, SessionEndedCard } from "./state-cards";
import { ToastStack } from "./toasts";

/**
 * The states catalog itself. Every string here is sample content, so the screen
 * reaches this module only through a build-gated dynamic import.
 */
export default function StatesReference() {
  const t = useT(statesReferenceMessages);
  return (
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
  );
}
