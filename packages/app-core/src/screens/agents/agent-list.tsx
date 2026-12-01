import { Chip, Icon, Skeleton } from "@dewee/ui";
import { Link } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import type { AgentSummary } from "../../features/agents/model";
import { ActionsOff, OffButton } from "../../features/agents/ui";
import { useT } from "../../runtime";
import { agentsMessages } from "./messages";

function StatusLabel({ agent }: { agent: AgentSummary }) {
  const t = useT(agentsMessages);
  if (agent.partnerOrg) return <span className="tag tag-b">{t("partner")}</span>;
  if (agent.status === "working") return <Chip>{t("working")}</Chip>;
  if (agent.status === "idle") return <span className="small muted">{t("idle")}</span>;
  return null;
}

/** Workspace roster. Partner agents open the shared room where they act. */
export function AgentList({ agents, selectedId, loading }: { agents: AgentSummary[]; selectedId?: string; loading: boolean }) {
  const t = useT(agentsMessages);
  const tl = useT(laneMessages);
  return (
    <aside className="side ak-side ak-w280" aria-label={t("listLabel")}>
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {t("workspaceAgents")}
      </div>
      {loading ? (
        <div style={{ padding: "0 10px" }}>
          <Skeleton lines={4} />
        </div>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {agents.map((a) => {
            const on = a.id === selectedId;
            return (
              <li key={a.id}>
                <Link
                  className={on ? "list-i on" : "list-i"}
                  to={a.partnerOrg ? "/shared" : `/agents/${encodeURIComponent(a.id)}`}
                  aria-current={on ? "page" : undefined}
                >
                  <span
                    className={a.partnerOrg ? "av av-sm av-g" : "av av-sm av-a"}
                    style={a.partnerOrg ? { borderRadius: 7 } : undefined}
                    aria-hidden="true"
                  >
                    {a.name ? a.name.charAt(0).toUpperCase() : "?"}
                  </span>
                  <span className={a.name ? "grow" : "grow muted"}>{a.name ?? tl("unnamedAgent")}</span>
                  <StatusLabel agent={a} />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      <div style={{ margin: "12px 10px 0" }}>
        <ActionsOff reason={t("newAgentOff")}>
          {(describedBy) => (
            <OffButton className="btn btn-sm" describedBy={describedBy}>
              <Icon name="plus" size={12} />
              {t("newAgent")}
            </OffButton>
          )}
        </ActionsOff>
      </div>
    </aside>
  );
}
