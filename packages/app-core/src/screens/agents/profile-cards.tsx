import { Chip, Skeleton, Tag } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import type { PermissionTier } from "../../features/agents/demo-samples";
import { useWorkspaceSkills } from "../../features/agents/hooks";
import { laneMessages } from "../../features/agents/messages";
import { type AgentProfile, formatMoney } from "../../features/agents/model";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff, OffButton } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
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

/**
 * Workspace skills from `skills.list`, which has no agent filter. They are
 * labelled as the workspace's, never as this agent's. A skill the server
 * reports as disabled is labelled off, not shown as active.
 */
function WorkspaceSkills() {
  const t = useT(agentsMessages);
  const skills = useWorkspaceSkills();
  const failure = useReadFailure(skills.error);
  // "Not reported" only when the server says it does not offer skills; any other failure is a failed load.
  const notOffered = failure.kind === "unsupported" || (failure.kind === "unavailable" && !failure.retryable);
  if (skills.isPending) return <Skeleton lines={1} />;
  if (skills.isError) return <span className="small muted">{notOffered ? t("skillsUnavailable") : t("skillsError")}</span>;
  return (
    <div className="row wrap s13" style={{ gap: 6, borderTop: "1px solid var(--rule)", paddingTop: 10 }}>
      <span className="sub">{t("workspaceSkills")}</span>
      <span className="small muted" style={{ flexBasis: "100%" }}>
        {t("workspaceSkillsHint")}
      </span>
      {skills.data.length === 0 && <span className="small muted">{t("skillsNone")}</span>}
      {skills.data.map((s) =>
        s.enabled ? (
          <Tag key={s.key}>{s.name ?? t("unnamedSkill")}</Tag>
        ) : (
          <span key={s.key} className="tag muted" style={{ textDecoration: "line-through" }}>
            {t("skillOff", { name: s.name ?? t("unnamedSkill") })}
          </span>
        ),
      )}
    </div>
  );
}

/** Permission tiers are sample-only until the server reports them. */
export function CapabilitiesCard({ agentId }: { agentId: string }) {
  const t = useT(agentsMessages);
  const locale = useLocale();
  const { samples } = useDemoSamples();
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
      <WorkspaceSkills />
      <ActionsOff reason={t("changePermissionsOff")}>
        {(describedBy) => (
          <OffButton className="btn btn-sm" describedBy={describedBy}>
            {t("changePermissions")}
          </OffButton>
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
