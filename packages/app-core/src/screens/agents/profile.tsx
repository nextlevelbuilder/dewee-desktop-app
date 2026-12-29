import { formatNumber, RpcError } from "@dewee/core";
import { avatarInitials, Skeleton } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useAgentProfile } from "../../features/agents/hooks";
import { laneMessages } from "../../features/agents/messages";
import { formatMoney } from "../../features/agents/model";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff, LaneDemoBadge, LoadError, OffButton, StatCard } from "../../features/agents/ui";
import { newConversationWith } from "../../features/conversation/new-conversation-link";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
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

/** Live direct messages are between people. An agent always opens its dedicated conversation. */
function MessageLink({ agentId }: { agentId: string }) {
  const t = useT(agentsMessages);
  const threads = useAvailability("direct-messages") === "demo";
  const target = threads ? { to: `/dm/${encodeURIComponent(agentId)}` } : newConversationWith(agentId);
  return (
    <Link className="btn" {...target}>
      {t("message")}
    </Link>
  );
}

/** Who the agent is, with what can be done with it on the right. */
function ProfileHeader({
  name,
  partner,
  partnerOrg,
  description,
  children,
}: {
  name?: string;
  partner: boolean;
  partnerOrg?: string;
  description?: string;
  children: ReactNode;
}) {
  const t = useT(agentsMessages);
  const tl = useT(laneMessages);
  const { demo } = useRuntime();
  const locale = useLocale();
  return (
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
        {description && <div className="sub">{description}</div>}
      </div>
      {children}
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
  const query = useAgentProfile(agentId);
  // Try again keeps its notice and focus in place while it runs, as on the roster.
  const shown = useRetryInPlace(query);
  const unsupported = useReadFailure(shown.error).kind === "unsupported";
  // A server without the profile read still lists the agent, so what the roster says is shown.
  if (shown.failed && unsupported)
    return (
      <>
        <ProfileHeader name={rosterName} partner={partner} partnerOrg={partnerOrg}>
          <MessageLink agentId={agentId} />
        </ProfileHeader>
        <div className="tile-band thin" aria-hidden="true" />
        <div className="small muted">{t("detailsUnavailable")}</div>
      </>
    );
  if (shown.failed) return <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} notFoundBody={t("notFoundBody")} />;
  if (query.isPending) return <Skeleton lines={5} />;
  if (!query.data) return <LoadError error={NOT_FOUND} onRetry={shown.retry} notFoundBody={t("notFoundBody")} />;
  const profile = query.data;
  const name = profile.name ?? rosterName;
  return (
    <>
      <ProfileHeader name={name} partner={partner} partnerOrg={partnerOrg} description={profile.description}>
        <ActionsOff reason={t("giveTaskOff")}>
          {(describedBy) => (
            <>
              <MessageLink agentId={profile.id} />
              <OffButton className="btn-p" describedBy={describedBy}>
                {t("giveTask")}
              </OffButton>
            </>
          )}
        </ActionsOff>
      </ProfileHeader>
      <div className="tile-band thin" aria-hidden="true" />
      <OutcomeStats agentId={profile.id} />
      <div className="ak-grid-cards">
        <CapabilitiesCard agentId={profile.id} name={name ?? tl("unnamedAgent")} />
        <RoomsCard profile={profile} />
      </div>
    </>
  );
}
