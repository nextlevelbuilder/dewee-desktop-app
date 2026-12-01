import { formatNumber } from "@dewee/core";
import { Skeleton } from "@dewee/ui";
import { Link } from "react-router";
import { useAgentProfile } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff, LaneDemoBadge, LoadError, StatCard } from "../../features/agents/ui";
import { useLocale, useRuntime, useT } from "../../runtime";
import { agentsMessages } from "./messages";
import { CapabilitiesCard, RoomsCard } from "./profile-cards";

function OutcomeStats({ agentId }: { agentId: string }) {
  const t = useT(agentsMessages);
  const locale = useLocale();
  const { samples, pending } = useDemoSamples();
  const stats = samples?.demoAgentStats[agentId];
  if (pending) return <Skeleton lines={2} />;
  if (!stats) return <div className="small muted">{t("metricsUnavailable")}</div>;
  return (
    <div className="ak-grid-stats">
      <StatCard label={t("accepted30d")} value={formatNumber(stats.accepted30d, locale)} />
      <StatCard label={t("firstPass")} value={`${formatNumber(stats.firstPassPct, locale)}%`} />
      <StatCard label={t("costPerAccepted")} value={formatMoney(stats.costPerAccepted, "VND", locale)} />
    </div>
  );
}

export function AgentProfileView({ agentId, partnerOrg }: { agentId: string; partnerOrg?: string }) {
  const t = useT(agentsMessages);
  const { demo } = useRuntime();
  const query = useAgentProfile(agentId);
  if (query.isPending) return <Skeleton lines={5} />;
  if (query.isError || !query.data)
    return <LoadError error={query.error} onRetry={() => void query.refetch()} notFoundBody={t("notFoundBody")} />;
  const profile = query.data;
  return (
    <>
      <div className="row wrap" style={{ gap: 16 }}>
        <span className="av av-a" style={{ width: 64, height: 64, fontSize: 26, borderRadius: 18 }} aria-hidden="true">
          {profile.name.charAt(0).toUpperCase()}
        </span>
        <div className="ak-title">
          <div className="row wrap" style={{ gap: 8 }}>
            <h1 className="h1" style={{ fontSize: 34 }}>
              {profile.name}
            </h1>
            {partnerOrg && <span className="tag tag-b">{t("partnerOf", { org: partnerOrg })}</span>}
            {demo && <LaneDemoBadge />}
          </div>
          {profile.description && <div className="sub">{profile.description}</div>}
        </div>
        <ActionsOff reason={t("giveTaskOff")}>
          {(describedBy) => (
            <>
              <Link className="btn" to={`/dm/${encodeURIComponent(profile.id)}`}>
                {t("message")}
              </Link>
              <button type="button" className="btn-p" disabled aria-describedby={describedBy}>
                {t("giveTask")}
              </button>
            </>
          )}
        </ActionsOff>
      </div>
      <div className="tile-band thin" aria-hidden="true" />
      <OutcomeStats agentId={profile.id} />
      <div className="ak-grid-cards">
        <CapabilitiesCard agentId={profile.id} />
        <RoomsCard profile={profile} />
      </div>
    </>
  );
}
