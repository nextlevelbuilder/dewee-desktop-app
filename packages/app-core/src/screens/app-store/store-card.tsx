import { formatNumber } from "@dewee/core";
import { Link } from "react-router";
import { AppIcon, TrustLabel, useLocalized } from "../../features/apps/components";
import type { CatalogEntry } from "../../features/apps/types";
import { useLocale, useT } from "../../runtime";
import { storeMessages } from "./messages";

function CardAction({ entry }: { entry: CatalogEntry }) {
  const t = useT(storeMessages);
  if (entry.trust === "mcp") {
    return (
      <Link className="btn btn-sm" to="/plugins" aria-label={t("manageApp", { name: entry.name })}>
        {t("manage")}
      </Link>
    );
  }
  if (entry.installed) {
    return (
      <Link className="btn btn-sm" to={`/apps/${entry.id}`} aria-label={t("openApp", { name: entry.name })}>
        {t("open")}
      </Link>
    );
  }
  // Official apps are added from their detail page; community packages always go through install review.
  const to = entry.trust === "community" ? `/apps/${entry.id}/install` : `/apps/${entry.id}`;
  return (
    <Link className="btn btn-sm" to={to} aria-label={t("addApp", { name: entry.name })}>
      {t("add")}
    </Link>
  );
}

export function StoreCard({ entry }: { entry: CatalogEntry }) {
  const t = useT(storeMessages);
  const locale = useLocale();
  const pick = useLocalized();
  const titleId = `app-card-${entry.id}`;
  const status = entry.mcpServer
    ? t("fromServer", { server: entry.mcpServer.name, version: entry.mcpServer.version })
    : entry.installed
      ? t("installedVersion", { version: entry.version })
      : entry.installs !== undefined
        ? t("installs", { count: formatNumber(entry.installs, locale) })
        : t("byPublisher", { publisher: entry.publisher });
  return (
    <article className="card pad col" style={{ gap: 10 }} aria-labelledby={titleId}>
      <div className="row">
        <AppIcon name={entry.name} mono={entry.mono} color={entry.color} iconUrl={entry.iconUrl} />
        <div className="grow" style={{ minWidth: 0 }}>
          <b id={titleId}>{entry.name}</b>
          <div className="row" style={{ gap: 6, marginTop: 2 }}>
            <TrustLabel trust={entry.trust} compact />
          </div>
        </div>
      </div>
      <div className="s13 sub grow">{pick(entry.summary)}</div>
      <div className="row small muted">
        <span className="grow">{status}</span>
        <CardAction entry={entry} />
      </div>
    </article>
  );
}
