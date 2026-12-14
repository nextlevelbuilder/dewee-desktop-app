import { formatNumber, RpcError } from "@dewee/core";
import { avatarInitials, Skeleton } from "@dewee/ui";
import { Link } from "react-router";
import { useAgentProfile } from "../../features/agents/hooks";
import { laneMessages } from "../../features/agents/messages";
import { formatMoney } from "../../features/agents/model";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff, LaneDemoBadge, LoadError, OffButton, StatCard } from "../../features/agents/ui";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useRetryInPlace } from "../../shared/retry-action";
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

/** A null profile (no such agent) is explained with the same notice as a NOT_FOUND error. */
const NOT_FOUND = new RpcError({ code: "NOT_FOUND", message: "Agent not found" });

export function AgentProfileView({
  agentId,
  rosterName,
  partner,
  partnerOrg,
}: {
  agentId: string;
  rosterName?: string;
  partner: boolean;
  partnerOrg?: string;
}) {
  const t = useT(agentsMessages);
  const tl = useT(laneMessages);
  const { demo } = useRuntime();
  const locale = useLocale();
  const query = useAgentProfile(agentId);
  // Try again keeps its notice and focus in place while it runs, as on the roster.
  const shown = useRetryInPlace(query);
  if (shown.failed) return <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} notFoundBody={t("notFoundBody")} />;
  if (query.isPending) return <Skeleton lines={5} />;
  if (!query.data) return <LoadError error={NOT_FOUND} onRetry={shown.retry} notFoundBody={t("notFoundBody")} />;
  const profile = query.data;
  const name = profile.name ?? rosterName;
  return (
    <>
      <div className="row wrap" style={{ gap: 16 }}>
        <span className="av av-a" style={{ width: 64, height: 64, fontSize: 26, borderRadius: 18 }} aria-hidden="true">
          {avatarInitials(name ?? "", locale)}
        </span>
        <div className="ak-title">
          <div className="row wrap" style={{ gap: 8 }}>
            <h1 className="h1" style={{ fontSize: 34 }}>
              {name ?? tl("unnamedAgent")}
            </h1>
            {partner && <span className="tag tag-b">{partnerOrg ? t("partnerOf", { org: partnerOrg }) : t("partnerAgent")}</span>}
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
              <OffButton className="btn-p" describedBy={describedBy}>
                {t("giveTask")}
              </OffButton>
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
