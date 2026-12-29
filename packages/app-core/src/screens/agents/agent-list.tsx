import { avatarInitials, Chip, Icon, Skeleton } from "@dewee/ui";
import { useState } from "react";
import { Link } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import type { AgentSummary } from "../../features/agents/model";
import { ActionsOff, OffButton } from "../../features/agents/ui";
import { SignInAgain } from "../../features/work/parts";
import { useLocale, useT } from "../../runtime";
import { adminMessages } from "./admin-messages";
import { useAgentAdmin } from "./admin-shared";
import { agentsMessages } from "./messages";
import { NewAgentDialog } from "./new-agent-dialog";

function StatusLabel({ agent }: { agent: AgentSummary }) {
  const t = useT(agentsMessages);
  if (agent.partner) return <span className="tag tag-b">{t("partner")}</span>;
  if (agent.status === "working") return <Chip>{t("working")}</Chip>;
  if (agent.status === "idle") return <span className="small muted">{t("idle")}</span>;
  return null;
}

/** Workspace roster. Partner agents open the shared room where they act. */
export function AgentList({ agents, selectedId, loading }: { agents: AgentSummary[]; selectedId?: string; loading: boolean }) {
  const t = useT(agentsMessages);
  const tl = useT(laneMessages);
  const locale = useLocale();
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
                  to={a.partner ? "/shared" : `/agents/${encodeURIComponent(a.id)}`}
                  aria-current={on ? "page" : undefined}
                >
                  <span className={a.partner ? "av av-sm av-a av-g" : "av av-sm av-a"} aria-hidden="true">
                    {avatarInitials(a.name ?? "", locale)}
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
        <NewAgent />
      </div>
    </aside>
  );
}

/** Creating an agent: a button for an owner or admin, otherwise why there is none. */
function NewAgent() {
  const t = useT(agentsMessages);
  const ta = useT(adminMessages);
  const admin = useAgentAdmin();
  const [open, setOpen] = useState(false);
  const label = (
    <>
      <Icon name="plus" size={12} />
      {t("newAgent")}
    </>
  );
  if (admin === "live")
    return (
      <>
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          {label}
        </button>
        <NewAgentDialog open={open} onClose={() => setOpen(false)} />
      </>
    );
  if (admin === "scope")
    return (
      <div className="col" style={{ gap: 6 }}>
        <span className="small muted">{ta("scopeBody")}</span>
        <div className="row">
          <SignInAgain />
        </div>
      </div>
    );
  const reason = admin === "forbidden" ? ta("forbiddenCreate") : admin === "off" ? ta("offCreate") : t("newAgentOff");
  return (
    <ActionsOff reason={reason}>
      {(describedBy) => (
        <OffButton className="btn btn-sm" describedBy={describedBy}>
          {label}
        </OffButton>
      )}
    </ActionsOff>
  );
}
