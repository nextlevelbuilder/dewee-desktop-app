import { Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useAgents } from "../../features/agents/hooks";
import { LoadError } from "../../features/agents/ui";
import { useT } from "../../runtime";
import { useRetryInPlace } from "../../shared/retry-action";
import { AgentList } from "./agent-list";
import { agentsMessages } from "./messages";
import { PendingChanges } from "./pending-changes";
import { PermissionsDialog } from "./permissions-dialog";
import { AgentProfileView } from "./profile";

/**
 * Board 12: workspace agent roster and one agent's profile.
 *
 * The Gateway answers `agent.identity.get` for an unknown id with a minimal
 * record instead of an error, so the roster is used to decide whether a
 * linked agent can be shown. The roster lists only agents that are switched
 * on, so a miss says nothing about why (off, still being set up, removed or
 * not shared), and a cached roster may be stale: on a miss the roster is
 * fetched again once for that id (once per visit to it), and the
 * cause-neutral notice appears only if the fresh roster still lacks it. Its
 * identity is never read meanwhile.
 */
export default function AgentsScreen() {
  const t = useT(agentsMessages);
  const { agentId } = useParams();
  const agents = useAgents();
  const { refetch, isSuccess, isFetching } = agents;
  const list = agents.data ?? [];
  const selected = agentId ? list.find((a) => a.id === agentId) : list.find((a) => !a.partner);
  const missing = Boolean(agentId) && isSuccess && !selected;
  const [recheckedFor, setRecheckedFor] = useState<string>();
  // A check holds only while the route stays on that agent: moving to another
  // id clears it, so returning later checks a fresh roster again.
  useEffect(() => {
    if (recheckedFor !== undefined && recheckedFor !== agentId) setRecheckedFor(undefined);
  }, [agentId, recheckedFor]);
  useEffect(() => {
    if (!missing || !agentId || recheckedFor === agentId) return;
    setRecheckedFor(agentId);
    void refetch();
  }, [missing, agentId, recheckedFor, refetch]);
  const rechecking = missing && (recheckedFor !== agentId || isFetching);
  // A person's Try again keeps the notice (and the focused button) in place while it runs,
  // instead of the loading skeleton replacing it.
  const shown = useRetryInPlace(agents);
  // Reopened from a waiting request whose agent has changed since it was reviewed.
  const [reviewing, setReviewing] = useState<{ agentId: string; name: string }>();
  return (
    <div className="ak-screen">
      <AgentList agents={list} selectedId={selected?.id} loading={agents.isPending && !shown.failed} />
      <main className="main ak-page" aria-label={t("title")}>
        <PendingChanges onReview={(agentId, name) => setReviewing({ agentId, name })} />
        <PermissionsDialog agentId={reviewing?.agentId} name={reviewing?.name ?? ""} onClose={() => setReviewing(undefined)} />
        {shown.failed ? (
          <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} />
        ) : agents.isPending || rechecking ? (
          <Skeleton lines={5} />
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
            title={t("agentUnavailableTitle")}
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
