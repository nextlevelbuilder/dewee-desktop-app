import { Button, Card, Chip, DemoBadge, Icon } from "@dewee/ui";
import { Link, useParams } from "react-router";
import {
  AppIcon,
  AppsDataGate,
  ContributionList,
  NotFoundNotice,
  OffButton,
  OffNotice,
  PAGE_STYLE,
  TrustLabel,
  useLocalized,
} from "../../features/apps/components";
import { canPin, findDockApp, pinApp, unpinApp } from "../../features/apps/dock";
import { appsMessages } from "../../features/apps/messages";
import { panelHref } from "../../features/apps/panel/panel-link";
import type { AppProfile, AppsData, CatalogEntry } from "../../features/apps/types";
import { useT } from "../../runtime";
import { useDock } from "../../shell/mini-app-dock";
import { detailMessages } from "./messages";
import { OrderPreviews } from "./order-previews";

const OFF_ID = "app-detail-off";
const OPEN_OFF_ID = "app-detail-open-off";
const STATE_TONE = { connected: "ok", "always-ask": "warn", reconnect: "bad" } as const;

/**
 * Pin only changes the local dock preference; nothing is sent to a server. The label says
 * what the next click does, so it carries no pressed state. Open panel opens a pinned app
 * beside a room; until the app is pinned it stays a dark control with that reason.
 */
function DockActions({ entry }: { entry: CatalogEntry }) {
  const t = useT(detailMessages);
  const { apps, setApps } = useDock();
  if (!canPin(entry)) return null;
  const pinned = findDockApp(apps, entry);
  return (
    <>
      <Button title={t("pinHint")} onClick={() => setApps(pinned ? unpinApp(apps, entry) : pinApp(apps, entry))}>
        <Icon name="pin" size={16} />
        {pinned ? t("unpin") : t("pin")}
      </Button>
      {pinned ? (
        <Link className="btn" to={panelHref(pinned.id, { pathname: "", search: "" })}>
          {t("openPanel")}
        </Link>
      ) : (
        <OffButton label={t("openPanel")} reasonId={OPEN_OFF_ID} reason={t("openPanelOff")} />
      )}
    </>
  );
}

function Header({ entry, profile }: { entry: CatalogEntry; profile?: AppProfile }) {
  const t = useT(detailMessages);
  const ta = useT(appsMessages);
  const pick = useLocalized();
  return (
    <div className="row wrap" style={{ gap: 18 }}>
      <AppIcon name={entry.name} mono={entry.mono} color={entry.color} iconUrl={entry.iconUrl} size={68} />
      <div className="grow" style={{ minWidth: 220 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <h1 className="h1" style={{ fontSize: 36, margin: 0 }}>
            {entry.name}
          </h1>
          <DemoBadge label={ta("demo")} title={ta("demoTitle")} />
        </div>
        <div className="sub">{pick(entry.summary)}</div>
        <div className="row small muted wrap" style={{ gap: 8, marginTop: 4 }}>
          <TrustLabel trust={entry.trust} />
          <span className="mono">{t("version", { version: entry.version })}</span>
          {profile?.reviewed && <span>{t("reviewed")}</span>}
          {profile && <span>{pick(profile.hosts)}</span>}
          <Chip tone={entry.installed ? "ok" : "neutral"}>{entry.installed ? t("installed") : t("notInstalled")}</Chip>
        </div>
      </div>
      <div className="row wrap" style={{ gap: 8 }}>
        {entry.trust === "mcp" ? (
          <Link className="btn" to="/plugins">
            {t("manageConnector")}
          </Link>
        ) : (
          <>
            <DockActions entry={entry} />
            {entry.installed && <OffButton label={t("settings")} reasonId={OFF_ID} reason={t("privilegedOff")} />}
            <OffButton
              variant="primary"
              label={entry.installed ? t("addToRooms") : t("addToWorkspace")}
              reasonId={OFF_ID}
              reason={entry.installed ? t("privilegedOff") : ta("installOff")}
            />
          </>
        )}
      </div>
    </div>
  );
}

function ProfileCards({ profile }: { profile: AppProfile }) {
  const t = useT(detailMessages);
  const pick = useLocalized();
  const [current, ...previous] = profile.versions;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 16 }}>
      <section className="card pad col" aria-labelledby="app-contributes">
        <b id="app-contributes">{t("contributes")}</b>
        <ContributionList items={profile.contributes} />
      </section>
      <section className="card pad col" aria-labelledby="app-data-access">
        <b id="app-data-access">{t("dataAccess")}</b>
        {profile.dataAccess.map((row) => (
          <div key={row.label.en} className="row s13">
            <span className="grow">{pick(row.label)}</span>
            <Chip tone={STATE_TONE[row.state]}>{t(`state_${row.state}`)}</Chip>
          </div>
        ))}
        <div className="row s13">
          <span className="grow">{t("rooms")}</span>
          <span className={profile.rooms.length ? undefined : "muted"}>
            {profile.rooms.length ? profile.rooms.map((r) => `# ${r}`).join(", ") : t("noRooms")}
          </span>
        </div>
        <div className="eyebrow" style={{ marginTop: 4 }}>
          {t("versions")}
        </div>
        {current && (
          <div className="row s13">
            <span className="mono small grow">{current}</span>
            <span className="small muted">{t("current")}</span>
          </div>
        )}
        {previous.map((v) => (
          <div key={v} className="row s13">
            <span className="mono small grow">{v}</span>
            <OffButton small label={t("rollBack")} reasonId={OFF_ID} reason={t("privilegedOff")} />
          </div>
        ))}
      </section>
    </div>
  );
}

function Detail({ data, appId }: { data: AppsData; appId: string }) {
  const t = useT(detailMessages);
  const ta = useT(appsMessages);
  const dockApps = useDock((s) => s.apps);
  const entry = data.catalog.find((e) => e.id === appId);
  if (!entry) return <NotFoundNotice />;
  const profile = data.profiles[entry.id];
  return (
    <>
      <Header entry={entry} profile={profile} />
      {entry.trust !== "mcp" && <OffNotice id={OFF_ID} reason={entry.installed ? t("privilegedOff") : ta("installOff")} />}
      {canPin(entry) && !findDockApp(dockApps, entry) && (
        <div id={OPEN_OFF_ID} className="small muted">
          {t("openPanelOff")}
        </div>
      )}
      <div className="tile-band thin" aria-hidden="true" />
      {profile?.preview && <OrderPreviews preview={profile.preview} />}
      {profile ? (
        <ProfileCards profile={profile} />
      ) : (
        <Card>
          <span className="s13 sub">{t("noDetails")}</span>
        </Card>
      )}
    </>
  );
}

export default function AppDetailScreen() {
  const ta = useT(appsMessages);
  const { appId = "" } = useParams();
  return (
    <main className="main" style={PAGE_STYLE}>
      <Link to="/apps" className="small row" style={{ gap: 4, display: "inline-flex", alignSelf: "flex-start" }}>
        <Icon name="back" size={14} />
        {ta("backToApps")}
      </Link>
      <AppsDataGate feature="apps">{(data) => <Detail data={data} appId={appId} />}</AppsDataGate>
    </main>
  );
}
