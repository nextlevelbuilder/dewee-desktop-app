import { Skeleton, StateNotice } from "@dewee/ui";
import { Link, useParams } from "react-router";
import { useAgents } from "../../features/agents/hooks";
import { LoadError } from "../../features/agents/ui";
import { useT } from "../../runtime";
import { AgentList } from "./agent-list";
import { agentsMessages } from "./messages";
import { AgentProfileView } from "./profile";

/** Board 12: workspace agent roster and one agent's profile. */
export default function AgentsScreen() {
  const t = useT(agentsMessages);
  const { agentId } = useParams();
  const agents = useAgents();
  const list = agents.data ?? [];
  const selected = agentId ? list.find((a) => a.id === agentId) : list.find((a) => !a.partner);
  const selectedId = agentId ?? selected?.id;
  return (
    <div className="ak-screen">
      <AgentList agents={list} selectedId={selectedId} loading={agents.isPending} />
      <main className="main ak-page" aria-label={t("title")}>
        {agents.isPending ? (
          <Skeleton lines={5} />
        ) : agents.isError ? (
          <LoadError error={agents.error} onRetry={() => void agents.refetch()} />
        ) : selectedId ? (
          <AgentProfileView
            key={selectedId}
            agentId={selectedId}
            rosterName={selected?.name}
            partner={selected?.partner ?? false}
            partnerOrg={selected?.partnerOrg}
          />
        ) : list.length > 0 ? (
          <StateNotice
            title={t("partnerOnlyTitle")}
            body={t("partnerOnlyBody")}
            action={
              <Link className="btn" to="/shared">
                {t("openShared")}
              </Link>
            }
          />
        ) : (
          <StateNotice title={t("emptyTitle")} body={t("emptyBody")} />
        )}
      </main>
    </div>
  );
}
