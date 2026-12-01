import { formatTime } from "@dewee/core";
import { Icon } from "@dewee/ui";
import { Link } from "react-router";
import { useLocale, useRuntime, useT } from "../../../runtime";
import { useDock } from "../../../shell/mini-app-dock";
import { useDemoPins } from "../demo-store";
import type { CompareBarsData, MiniAppCardData, TableWidgetData } from "../types";
import { OffButton, useWidgetActions } from "../ui-helpers";
import { widgetMessages } from "../widget-messages";

const pinId = (title: string) => `w-${title}`;

/** Two-series bar comparison with snapshot time, source, Pin and Open live. */
export function CompareWidget({ data }: { data: CompareBarsData }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const { demo } = useRuntime();
  const pins = useDemoPins();
  const { openApp } = useWidgetActions();
  const apps = useDock((s) => s.apps);
  // The live source is an installed app matched by id; a name in message text proves nothing.
  const sourceApp = data.sourceAppId ? apps.find((a) => a.id === data.sourceAppId) : undefined;
  const pinned = pins.pins.some((p) => p.id === pinId(data.title));
  const max = Math.max(1, ...data.rows.flatMap((r) => [r.a, r.b]));
  const pct = (v: number) => `${Math.round((v / max) * 100)}%`;
  return (
    <div className="widget" style={{ marginTop: 6 }}>
      <div className="whead">
        <span className="trust off">{t("chart")}</span>
        <b className="grow">{data.title}</b>
        {data.snapshotAt !== undefined && <span>{t("snapshot", { time: formatTime(new Date(data.snapshotAt), locale) })}</span>}
      </div>
      <div className="col" style={{ padding: "12px 14px", gap: 8 }}>
        <table className="sr">
          <caption>{data.title}</caption>
          <thead>
            <tr>
              <th scope="col" />
              <th scope="col">{data.legend[0]}</th>
              <th scope="col">{data.legend[1]}</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.label}>
                <th scope="row">{r.label}</th>
                <td>{r.a}</td>
                <td>{r.b}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.rows.map((r) => (
          <div key={r.label} className="row s13" aria-hidden="true">
            <span style={{ width: "38%", maxWidth: 150, flex: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {r.label}
            </span>
            <div className="grow col" style={{ gap: 3 }}>
              <div className="bar">
                <span style={{ width: pct(r.a) }} />
              </div>
              <div className="bar">
                <span style={{ width: pct(r.b), background: "var(--bronze)" }} />
              </div>
            </div>
          </div>
        ))}
        <div className="row small muted" style={{ gap: 14 }} aria-hidden="true">
          <span className="row" style={{ gap: 5 }}>
            <i style={{ width: 10, height: 10, borderRadius: 2, background: "var(--accent)" }} />
            {data.legend[0]}
          </span>
          <span className="row" style={{ gap: 5 }}>
            <i style={{ width: 10, height: 10, borderRadius: 2, background: "var(--bronze)" }} />
            {data.legend[1]}
          </span>
        </div>
      </div>
      <div className="wfoot">
        {data.source && <span>{t("source", { source: data.source })}</span>}
        <span style={{ marginLeft: "auto" }} />
        {demo ? (
          <button
            type="button"
            className="btn-g btn-sm"
            aria-pressed={pinned}
            onClick={() => pins.add({ id: pinId(data.title), label: data.title, appId: sourceApp?.id, live: true })}
          >
            <Icon name="pin" size={13} />
            {pinned ? t("pinned") : t("pin")}
          </button>
        ) : (
          <OffButton className="btn-g btn-sm" reason={t("pinOff")}>
            {t("pin")}
          </OffButton>
        )}
        {demo && openApp && sourceApp ? (
          <button type="button" className="btn-g btn-sm" onClick={() => openApp(sourceApp.id)}>
            {t("openLive")}
          </button>
        ) : (
          <OffButton className="btn-g btn-sm" reason={t("openLiveOff")}>
            {t("openLive")}
          </OffButton>
        )}
      </div>
    </div>
  );
}

export function TableWidget({ data, label, wide }: { data: TableWidgetData; label?: string; wide?: boolean }) {
  const t = useT(widgetMessages);
  return (
    <div className="widget" style={wide ? { maxWidth: "none" } : { marginTop: 6 }}>
      <div className="whead">
        <span className="trust off">{label ?? t("table")}</span>
        <b className="grow">{data.title}</b>
      </div>
      <table className="tbl">
        <caption className="sr">{data.title}</caption>
        <tbody>
          {data.rows.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td className="mono" style={{ textAlign: "right" }}>
                {r.value}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.footer && <div className="wfoot">{data.footer}</div>}
    </div>
  );
}

/**
 * A mini-app page shared into a message. Identity, icon and trust badge come from the
 * installed catalog by app id; a message can never make an app look official.
 */
export function MiniAppCard({ data }: { data: MiniAppCardData }) {
  const t = useT(widgetMessages);
  const app = useDock((s) => s.apps.find((a) => a.id === data.appId));
  return (
    <div className="widget" style={{ marginTop: 6 }}>
      <div className="whead">
        {app ? (
          <span className={app.trust === "official" ? "trust off" : "trust com"}>
            {app.trust === "official" ? t("miniOfficial") : t("miniCommunity")}
          </span>
        ) : (
          <span className="chip chip-n">{t("miniNotInstalled")}</span>
        )}
        <b className="grow">
          {app?.name ?? data.appName} · {data.page}
        </b>
        {data.version && <span>{data.version}</span>}
      </div>
      <div className="row" style={{ padding: "12px 14px", gap: 14 }}>
        <span
          className={app?.iconUrl ? "app-ic img" : "app-ic"}
          aria-hidden="true"
          style={{ width: 44, height: 44, flex: "none", color: app?.iconUrl ? undefined : app?.color }}
        >
          {app?.iconUrl ? <img src={app.iconUrl} alt="" /> : (app?.mono ?? (data.appName.slice(0, 2).toUpperCase() || "?"))}
        </span>
        <div className="grow s13">
          <b>{data.summary}</b>
          <div className="sub">{data.detail}</div>
        </div>
        {app ? (
          <Link className="btn btn-sm" to={app.href}>
            {t("open")}
          </Link>
        ) : (
          <OffButton reason={t("miniNotInstalledBody")}>{t("open")}</OffButton>
        )}
      </div>
      {app?.trust === "community" && (
        <div className="wfoot">
          <Icon name="lock" size={12} />
          <span>{t("sandboxed")}</span>
        </div>
      )}
    </div>
  );
}
