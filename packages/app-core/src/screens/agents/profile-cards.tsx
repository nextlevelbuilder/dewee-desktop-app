import { Chip, Tag } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import type { PermissionTier } from "../../features/agents/demo-samples";
import { useAgentSkills } from "../../features/agents/hooks";
import { laneMessages } from "../../features/agents/messages";
import { type AgentProfile, formatMoney } from "../../features/agents/model";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { agentsMessages } from "./messages";

const tierTone = { allowed: "ok", asks: "warn", never: "bad" } as const;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row s13 wrap">
      <span className="grow">{label}</span>
      <span>{children}</span>
    </div>
  );
}

/** Permission tiers are sample-only until the server reports them; skills come from `skills.list`. */
export function CapabilitiesCard({ agentId }: { agentId: string }) {
  const t = useT(agentsMessages);
  const locale = useLocale();
  const { samples } = useDemoSamples();
  const skills = useAgentSkills(agentId);
  const tiers = samples?.demoPermissions[agentId];
  const tierLabel: Record<PermissionTier, string> = { allowed: t("allowed"), asks: t("asks"), never: t("never") };
  return (
    <section className="card pad col" aria-labelledby="ak-can-do">
      <b id="ak-can-do">{t("canDo")}</b>
      {tiers ? (
        <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }}>
          {tiers.map((p) => (
            <li key={p.label.en} className="row s13">
              <span className="grow">{p.label[locale]}</span>
              <Chip tone={tierTone[p.tier]}>{tierLabel[p.tier]}</Chip>
            </li>
          ))}
        </ul>
      ) : (
        <span className="small muted">{t("tiersUnavailable")}</span>
      )}
      {skills.data && skills.data.length > 0 && (
        <div className="row wrap s13" style={{ gap: 6 }}>
          <span className="sub">{t("skills")}</span>
          {skills.data.map((s) => (
            <Tag key={s.name}>{s.name}</Tag>
          ))}
        </div>
      )}
      <ActionsOff reason={t("changePermissionsOff")}>
        {(describedBy) => (
          <button type="button" className="btn btn-sm" disabled aria-describedby={describedBy}>
            {t("changePermissions")}
          </button>
        )}
      </ActionsOff>
    </section>
  );
}

export function RoomsCard({ profile }: { profile: AgentProfile }) {
  const t = useT(agentsMessages);
  const tl = useT(laneMessages);
  const locale = useLocale();
  const reply = { mentioned: t("replyMentioned"), coordinator: t("replyCoordinator"), always: t("replyAlways") };
  const hasRows = profile.replyRule || profile.rooms.length > 0 || profile.dailyBudget || profile.model;
  const meta = [
    profile.owner && t("owner", { name: profile.owner }),
    profile.version !== undefined && t("version", { n: profile.version }),
  ].filter((x): x is string => typeof x === "string");
  return (
    <section className="card pad col" aria-labelledby="ak-in-rooms">
      <b id="ak-in-rooms">{t("inRooms")}</b>
      {!hasRows && <span className="small muted">{tl("notReported")}</span>}
      {profile.replyRule && <Row label={t("replies")}>{reply[profile.replyRule]}</Row>}
      {profile.rooms.length > 0 && <Row label={t("rooms")}>{profile.rooms.map((r) => `# ${r}`).join(", ")}</Row>}
      {profile.dailyBudget && (
        <Row label={t("dailyBudget")}>
          <span className="mono">{formatMoney(profile.dailyBudget.amount, profile.dailyBudget.currency, locale)}</span>
        </Row>
      )}
      {profile.model && <Row label={t("model")}>{profile.model === "default" ? t("modelDefault") : profile.model}</Row>}
      <div className="small muted">
        {meta.length > 0 && `${meta.join(" · ")} · `}
        <Link to="/audit">{t("history")}</Link>
      </div>
    </section>
  );
}
