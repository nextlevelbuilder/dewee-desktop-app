import { Skeleton, StateNotice } from "@dewee/ui";
import { Link, useParams } from "react-router";
import { useAgents } from "../../features/agents/hooks";
import { laneMessages } from "../../features/agents/messages";
import { LoadError } from "../../features/agents/ui";
import { useT } from "../../runtime";
import { AgentList } from "./agent-list";
import { agentsMessages } from "./messages";
import { AgentProfileView } from "./profile";

/**
 * Board 12: workspace agent roster and one agent's profile. The roster decides
 * whether an agent exists: the Gateway answers `agent.identity.get` for an
 * unknown id with a minimal record instead of an error, so a deep link to an
 * agent missing from the roster is shown as not found and its identity is
 * never read.
 */
export default function AgentsScreen() {
  const t = useT(agentsMessages);
  const tl = useT(laneMessages);
  const { agentId } = useParams();
  const agents = useAgents();
  const list = agents.data ?? [];
  const selected = agentId ? list.find((a) => a.id === agentId) : list.find((a) => !a.partner);
  return (
    <div className="ak-screen">
      <AgentList agents={list} selectedId={selected?.id} loading={agents.isPending} />
      <main className="main ak-page" aria-label={t("title")}>
        {agents.isPending ? (
          <Skeleton lines={5} />
        ) : agents.isError ? (
          <LoadError error={agents.error} onRetry={() => void agents.refetch()} />
        ) : selected ? (
          <AgentProfileView
            key={selected.id}
            agentId={selected.id}
            rosterName={selected.name}
            partner={selected.partner}
            partnerOrg={selected.partnerOrg}
          />
        ) : agentId ? (
          <StateNotice
            title={tl("notFoundTitle")}
            body={t("notFoundBody")}
            action={
              <Link className="btn" to="/agents">
                {t("allAgents")}
              </Link>
            }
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
