import { formatNumber } from "@dewee/core";
import { Icon } from "@dewee/ui";
import type { KnowledgeSourceSample } from "../../features/agents/demo-samples";
import { relativeTime } from "../../features/agents/model";
import { useLocale, useT } from "../../runtime";
import { knowledgeMessages } from "./messages";

function Detail({ source }: { source: KnowledgeSourceSample }) {
  const t = useT(knowledgeMessages);
  const locale = useLocale();
  if (source.via === "google-sheets") return <>{t("sheetsSynced")}</>;
  if (source.items !== undefined) return <>{t("items", { kind: t(source.kind), n: formatNumber(source.items, locale) })}</>;
  return <>{t(source.kind)}</>;
}

function VisibleTo({ source }: { source: KnowledgeSourceSample }) {
  const t = useT(knowledgeMessages);
  const v = source.visibleTo;
  if (v.kind === "workspace") return <>{t("workspace")}</>;
  if (v.kind === "room") return <>{t("roomMembers", { room: v.room })}</>;
  if (v.kind === "partner") return <>{t("partnerReads", { room: v.room })}</>;
  return (
    <span className="row" style={{ gap: 4 }}>
      <Icon name="lock" size={13} />
      {t("onlyYou")}
    </span>
  );
}

function UsedBy({ source }: { source: KnowledgeSourceSample }) {
  const t = useT(knowledgeMessages);
  if (source.partnerReader) return <>{t("partnerAgent", { name: source.partnerReader })}</>;
  if (source.usedBy === "all") return <>{t("allAgents")}</>;
  if (source.usedBy.length === 0) return <span className="muted">{t("none")}</span>;
  return <>{source.usedBy.join(", ")}</>;
}

export function SourceTable({ sources }: { sources: KnowledgeSourceSample[] }) {
  const t = useT(knowledgeMessages);
  const locale = useLocale();
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 680 }}>
        <caption className="sr">{t("tableCaption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("colSource")}</th>
            <th scope="col">{t("colVisible")}</th>
            <th scope="col">{t("colUsedBy")}</th>
            <th scope="col">{t("colUpdated")}</th>
          </tr>
        </thead>
        <tbody>
          {sources.map((s) => (
            <tr key={s.id}>
              <td>
                <b>{s.name}</b>
                <div className="small muted">
                  <Detail source={s} />
                </div>
              </td>
              <td>
                <VisibleTo source={s} />
              </td>
              <td>
                <UsedBy source={s} />
              </td>
              <td className="muted">{relativeTime(s.updatedMinutesAgo, locale)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
