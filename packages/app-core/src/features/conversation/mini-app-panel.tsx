import { formatNumber } from "@dewee/core";
import { Chip, Icon, StateNotice } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useLocale, useRuntime, useT } from "../../runtime";
import { type DockApp, useDock } from "../../shell/mini-app-dock";
import { DEMO_REORDER_POINT, DEMO_STOCK, useDemoPins } from "./demo-data";
import { OffButton } from "./ui-helpers";
import { panelMessages } from "./widget-messages";

/** Sample version label for the official stock app in demo builds. */
const DEMO_VERSIONS: Record<string, string> = { kho: "v2.1" };

function AppIcon({ app, size = 28 }: { app: DockApp; size?: number }) {
  return (
    <span
      className={app.iconUrl ? "app-ic img" : "app-ic"}
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: 8, flex: "none", color: app.iconUrl ? undefined : app.color }}
    >
      {app.iconUrl ? <img src={app.iconUrl} alt="" /> : app.mono}
    </span>
  );
}

/** Demo content of the official "Kho hàng" stock mini-app (design board 04). */
function StockApp() {
  const t = useT(panelMessages);
  const locale = useLocale();
  const pins = useDemoPins();
  const [tab, setTab] = useState<"stock" | "in" | "out">("stock");
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const rows = DEMO_STOCK.filter((r) => !needle || r.title.toLowerCase().includes(needle) || r.sku.toLowerCase().includes(needle));
  const low = DEMO_STOCK.filter((r) => r.hcm < DEMO_REORDER_POINT);
  const lowest = Math.min(...DEMO_STOCK.map((r) => r.hcm));
  const pinned = pins.pins.some((p) => p.id === "p-stock");
  const tabs = [
    ["stock", t("tabStock")],
    ["in", t("tabIn")],
    ["out", t("tabOut")],
  ] as const;
  return (
    <>
      <div
        className="row"
        role="tablist"
        aria-label={t("tabs")}
        style={{ gap: 4, padding: "8px 12px", borderBottom: "1px solid var(--rule)" }}
      >
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "chip" : "chip chip-n"}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="col" role="tabpanel" style={{ padding: 12, gap: 12, flex: 1, overflow: "auto" }}>
        {tab !== "stock" ? (
          <div className="small muted">{t("noMoves")}</div>
        ) : (
          <>
            <label className="field">
              <span className="sr">{t("searchStock")}</span>
              <input
                className="input"
                type="search"
                placeholder={t("searchPlaceholder")}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
            {rows.length === 0 ? (
              <div className="small muted" role="status">
                {t("noMatch", { q })}
              </div>
            ) : (
              <div className="card" style={{ overflow: "hidden" }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{t("colTitle")}</th>
                      <th style={{ textAlign: "right" }}>HCM</th>
                      <th style={{ textAlign: "right" }}>HN</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.sku}>
                        <td>{r.title}</td>
                        <td
                          className="mono"
                          style={{ textAlign: "right", color: r.hcm < DEMO_REORDER_POINT ? "var(--danger)" : undefined }}
                        >
                          {formatNumber(r.hcm, locale)}
                        </td>
                        <td className="mono" style={{ textAlign: "right" }}>
                          {formatNumber(r.hn, locale)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="card pad col" style={{ gap: 6 }}>
              <div className="row small">
                <b className="grow">{t("lowStock")}</b>
                <Chip tone="bad">{t("lowCount", { n: low.length })}</Chip>
              </div>
              <div className="bar" aria-hidden="true">
                <span
                  style={{ width: `${Math.min(100, Math.round((lowest / DEMO_REORDER_POINT) * 100))}%`, background: "var(--danger)" }}
                />
              </div>
              <div className="small muted">{t("reorderPoint", { n: DEMO_REORDER_POINT })}</div>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn grow"
                style={{ justifyContent: "center" }}
                disabled={pinned}
                onClick={() => pins.add({ id: "p-stock", label: "Tồn kho HCM · Kho hàng", appId: "kho", live: true })}
              >
                <Icon name="pin" size={14} />
                {pinned ? t("pinnedToRoom") : t("pinToRoom")}
              </button>
              <OffButton className="btn-p grow" reason={t("shareOff")}>
                {t("shareInChat")}
              </OffButton>
            </div>
            <div className="small muted">{t("authority")}</div>
          </>
        )}
      </div>
    </>
  );
}

/**
 * Mini-app host for a room: a 340px side panel on wide windows, a bottom sheet on narrow
 * ones. The host itself ships dark; only the labelled demo stock app renders content.
 */
export function MiniAppPanel({ appId, onClose, variant = "panel" }: { appId: string; onClose(): void; variant?: "panel" | "sheet" }) {
  const t = useT(panelMessages);
  const { demo } = useRuntime();
  const app = useDock((s) => s.apps.find((a) => a.id === appId));
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => {
    if (variant === "sheet") ref.current?.querySelector<HTMLElement>("button")?.focus();
  }, [variant]);

  if (!app) return null;
  const version = demo ? DEMO_VERSIONS[app.id] : undefined;
  const body =
    demo && app.id === "kho" ? (
      <StockApp />
    ) : (
      <div style={{ padding: 12 }}>
        <StateNotice
          title={t("unavailableTitle", { name: app.name })}
          body={t("unavailableBody")}
          action={
            <Link className="btn btn-sm" to={app.href}>
              {t("openPage")}
            </Link>
          }
        />
      </div>
    );
  const head = (
    <div className="apphead">
      <AppIcon app={app} />
      <div className="grow">
        <b className="s13">{app.name}</b>
        <div className="row" style={{ gap: 6 }}>
          <span className={app.trust === "official" ? "trust off" : "trust com"}>
            {app.trust === "official" ? t("official") : t("community")}
          </span>
          {version && <span className="small muted">{version}</span>}
        </div>
      </div>
      {variant === "panel" && (
        <OffButton className="btn-g" reason={t("openInWindowOff")}>
          <Icon name="expand" size={16} label={t("openInWindow")} />
        </OffButton>
      )}
      <button type="button" className="btn-g" aria-label={t("close")} title={t("close")} onClick={onClose}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );

  if (variant === "sheet") {
    return (
      <>
        <button type="button" className="cv-sheet-scrim" aria-label={t("close")} tabIndex={-1} onClick={onClose} />
        <section ref={ref} className="cv-sheet" role="dialog" aria-modal="true" aria-label={app.name}>
          {head}
          {body}
        </section>
      </>
    );
  }
  return (
    <aside ref={ref} className="apppanel" aria-label={app.name}>
      {head}
      {body}
    </aside>
  );
}
