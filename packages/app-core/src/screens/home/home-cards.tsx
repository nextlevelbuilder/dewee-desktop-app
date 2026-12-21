import { Avatar, appAgentWikiUrl, Chip, Tag } from "@dewee/ui";
import { Link } from "react-router";
import { useNewConversationLink } from "../../features/conversation/new-conversation-link";
import type { HomeSummary } from "../../features/start/demo-registry";
import { SampleBadge } from "../../features/start/page-header";
import { useLocale, useT } from "../../runtime";
import { CardEmpty, type CardLoad, HomeCard } from "./home-card";
import { formatDuration } from "./home-format";
import { homeMessages } from "./messages";

type Props = { data: HomeSummary | undefined; load: CardLoad };

const KIND_TONE = { approval: "warn", question: "warn", review: "neutral", blocked: "bad" } as const;

export function NeedsYouCard({ data, load }: Props) {
  const t = useT(homeMessages);
  const items = data?.needsYou ?? [];
  return (
    <HomeCard title={t("needsYou")} link={{ to: "/inbox", label: t("inbox") }} load={load}>
      {items.length === 0 ? (
        <CardEmpty text={t("needsYouEmpty")} />
      ) : (
        items.map((n) => (
          <Link key={n.id} to={n.to} className="row s13 st-plain-link">
            <Chip tone={KIND_TONE[n.kind]}>{t(n.kind)}</Chip>
            <span className="grow">{n.title}</span>
            {n.at && <span className="small muted">{n.at}</span>}
          </Link>
        ))
      )}
    </HomeCard>
  );
}

export function AgentsCard({ data, load }: Props) {
  const t = useT(homeMessages);
  const agents = data?.agents ?? [];
  return (
    <HomeCard title={t("agentsAtWork")} link={{ to: "/agents", label: t("allAgents") }} load={load}>
      {agents.length === 0 ? (
        <CardEmpty text={t("agentsEmpty")} />
      ) : (
        agents.map((a) => (
          <div key={a.id} className="row s13">
            <Avatar name={a.name} kind="agent" small />
            <span className="grow">
              {a.name} · {a.activity}
            </span>
            {a.status.kind === "progress" ? (
              <Chip>{`${a.status.done}/${a.status.total}`}</Chip>
            ) : a.status.kind === "review" ? (
              <Chip>{t("review")}</Chip>
            ) : (
              <span className="small muted">{t("budget", { pct: a.status.pct })}</span>
            )}
          </div>
        ))
      )}
    </HomeCard>
  );
}

export function AcceptedCard({ data, load }: Props) {
  const t = useT(homeMessages);
  const locale = useLocale();
  const accepted = data?.accepted;
  return (
    <HomeCard title={t("accepted")} aside={<SampleBadge />} load={load} className="drum-corner">
      {accepted && (
        <>
          <div className="row">
            <span className="seal" aria-hidden="true">
              {accepted.count}
            </span>
            <div>
              <div className="h2">{t("acceptedCount", { n: accepted.count })}</div>
              <div className="small muted">{t("acceptedMedian", { time: formatDuration(accepted.medianMinutes, locale) })}</div>
            </div>
          </div>
          <div className="small sub">{t("acceptedLast", { what: accepted.last })}</div>
        </>
      )}
    </HomeCard>
  );
}

export function TodayCard({ data, load }: Props) {
  const t = useT(homeMessages);
  const items = data?.today ?? [];
  return (
    <HomeCard
      title={t("today")}
      aside={
        <>
          <span className="small muted">{data && t("fromSource", { source: data.todaySource })}</span>
          <SampleBadge />
        </>
      }
      load={load}
    >
      {items.length === 0 ? (
        <CardEmpty text={t("todayEmpty")} />
      ) : (
        items.map((e) => (
          <div key={`${e.at}-${e.title}`} className="row s13">
            <span className="mono muted" style={{ width: 52 }}>
              {e.at}
            </span>
            <span className="grow">{e.title}</span>
          </div>
        ))
      )}
    </HomeCard>
  );
}

export function RoomsCard({ data, load }: Props) {
  const t = useT(homeMessages);
  const rooms = data?.rooms ?? [];
  const newLink = useNewConversationLink();
  return (
    <HomeCard title={t("rooms")} load={load}>
      {rooms.length === 0 ? (
        <CardEmpty text={t("roomsEmpty")} action={{ to: newLink.to, label: newLink.room ? t("newRoom") : t("newConversation") }} />
      ) : (
        rooms.map((r) => (
          <Link key={r.id} className="list-i" to={r.to}>
            # {r.name}
            <span style={{ marginLeft: "auto" }}>
              {r.badge.kind === "task" ? (
                <Chip>{t("task")}</Chip>
              ) : r.badge.kind === "unread" ? (
                <Chip tone="neutral">{t("unread", { n: r.badge.count })}</Chip>
              ) : (
                <Tag bronze>{t("shared")}</Tag>
              )}
            </span>
          </Link>
        ))
      )}
    </HomeCard>
  );
}

export function SuggestedCard({ data, load }: Props) {
  const t = useT(homeMessages);
  const apps = data?.suggestions ?? [];
  if (load.status === "success" && apps.length === 0) return null;
  return (
    <HomeCard title={t("suggested")} link={{ to: "/apps", label: t("appStore") }} load={load}>
      {apps.map((a) => (
        <div key={a.id} className="row s13">
          <span className="app-ic img" aria-hidden="true" style={{ width: 32, height: 32 }}>
            <img src={appAgentWikiUrl} alt="" />
          </span>
          <div className="grow">
            <b>{a.name}</b>
            <div className="small muted">
              {t("communityPrefix")} · {a.summary}
            </div>
          </div>
          <Link className="btn btn-sm" to={a.to} aria-label={t("reviewAppLabel", { name: a.name })}>
            {t("reviewApp")}
          </Link>
        </div>
      ))}
    </HomeCard>
  );
}
