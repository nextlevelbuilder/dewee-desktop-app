import { Chip, StateNotice } from "@dewee/ui";
import { AppIcon, AppsDataGate, OffButton, OffNotice, PAGE_STYLE, PageHeader, useLocalized } from "../../features/apps/components";
import type { AppsData, Connector } from "../../features/apps/types";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { ConformanceTable } from "./conformance-table";
import { LiveInventory } from "./live-inventory";
import { pluginsMessages } from "./messages";

const OFF_ID = "plugins-off";
const STATUS_TONE = { on: "ok", reconnect: "bad", off: "neutral" } as const;

function ConnectorCard({ connector }: { connector: Connector }) {
  const t = useT(pluginsMessages);
  const pick = useLocalized();
  const titleId = `connector-${connector.id}`;
  return (
    <article className="card pad col" aria-labelledby={titleId}>
      <div className="row">
        <AppIcon name={connector.name} mono={connector.mono} color={connector.color} iconUrl={connector.iconUrl} size={36} />
        <div className="grow" style={{ minWidth: 0 }}>
          <b id={titleId}>{connector.name}</b>
          <div className="small muted">{t(`kind_${connector.kind}`, { version: connector.version ?? "" })}</div>
        </div>
        <Chip tone={STATUS_TONE[connector.status]}>{t(`status_${connector.status}`)}</Chip>
      </div>
      <div className="s13 sub">{pick(connector.summary)}</div>
      {connector.status === "reconnect" && (
        <div className="row">
          <OffButton small label={t("reconnect")} reasonId={OFF_ID} reason={t("privilegedOff")} />
        </div>
      )}
    </article>
  );
}

function Connectors({ data }: { data: AppsData }) {
  const t = useT(pluginsMessages);
  return (
    <>
      {data.connectors.length === 0 ? (
        <StateNotice title={t("emptyTitle")} body={t("emptyBody")} />
      ) : (
        <section
          aria-label={t("connectorsLabel")}
          style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(280px, 100%), 1fr))", gap: 14 }}
        >
          {data.connectors.map((c) => (
            <ConnectorCard key={c.id} connector={c} />
          ))}
        </section>
      )}
      {data.conformance.length > 0 && (
        <>
          <h2 className="divider eyebrow" style={{ margin: 0 }}>
            {t("conformance")}
          </h2>
          <ConformanceTable rows={data.conformance} connectors={data.connectors} />
        </>
      )}
    </>
  );
}

export default function PluginsScreen() {
  const t = useT(pluginsMessages);
  const { demo } = useRuntime();
  const live = useAvailability("plugins") === "live";
  return (
    <main className="main" style={PAGE_STYLE}>
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("title")}
        emphasis={t("titleEm")}
        demo={demo && !live}
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <OffButton label={t("importPackage")} reasonId={OFF_ID} reason={t("privilegedOff")} />
            <OffButton variant="primary" label={t("addServer")} reasonId={OFF_ID} reason={t("privilegedOff")} />
          </div>
        }
      />
      <OffNotice id={OFF_ID} reason={t("privilegedOff")} />
      {/* A server that reports the connectors group on: its real inventory. Otherwise the demo
          build's labelled samples, or the unavailable state. */}
      {live ? (
        <LiveInventory />
      ) : (
        <AppsDataGate feature="plugins" unavailable={{ title: t("unavailableTitle"), body: t("unavailableBody") }}>
          {(data) => <Connectors data={data} />}
        </AppsDataGate>
      )}
      <section className="card pad row wrap" aria-labelledby="plugins-import">
        <div className="grow" style={{ minWidth: 240 }}>
          <b id="plugins-import">{t("importTitle")}</b>
          <div className="s13 sub">{t("importBody")}</div>
          <div className="small muted" style={{ marginTop: 4 }}>
            {t("importReport")}
          </div>
        </div>
        <OffButton label={t("chooseFile")} reasonId={OFF_ID} reason={t("privilegedOff")} />
      </section>
    </main>
  );
}
