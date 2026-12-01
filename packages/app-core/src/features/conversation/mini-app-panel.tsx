import { formatNumber } from "@dewee/core";
import { Chip, Icon, StateNotice } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useLocale, useT } from "../../runtime";
import { type DockApp, useDock } from "../../shell/mini-app-dock";
import { MiniAppPanelBody } from "../apps/panel/panel-body";
import { useDemoPins } from "./demo-store";
import { type ConversationSamples, useConversationSamples } from "./samples";
import { OffButton } from "./ui-helpers";
import { panelMessages } from "./widget-messages";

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
function StockApp({ samples }: { samples: ConversationSamples }) {
  const { DEMO_STOCK, DEMO_REORDER_POINT, DEMO_WAREHOUSES, STOCK_PIN } = samples;
  const t = useT(panelMessages);
  const locale = useLocale();
  const pins = useDemoPins();
  const [tab, setTab] = useState<"stock" | "in" | "out">("stock");
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const rows = DEMO_STOCK.filter((r) => !needle || r.title.toLowerCase().includes(needle) || r.sku.toLowerCase().includes(needle));
  const low = DEMO_STOCK.filter((r) => r.hcm < DEMO_REORDER_POINT);
  const lowest = Math.min(...DEMO_STOCK.map((r) => r.hcm));
  const pinned = pins.pins.some((p) => p.id === STOCK_PIN.id);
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
                      <th style={{ textAlign: "right" }}>{DEMO_WAREHOUSES.hcm}</th>
                      <th style={{ textAlign: "right" }}>{DEMO_WAREHOUSES.hn}</th>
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
                <b className="grow">{t("lowStock", { site: DEMO_WAREHOUSES.hcm })}</b>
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
                aria-disabled={pinned}
                onClick={() => pins.add(STOCK_PIN)}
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

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Mini-app host for a room: a 340px side panel on wide windows, a bottom sheet on narrow
 * ones. The host itself ships dark; only the labelled demo stock app renders content.
 */
export function MiniAppPanel({ appId, onClose, variant = "panel" }: { appId: string; onClose(): void; variant?: "panel" | "sheet" }) {
  const t = useT(panelMessages);
  const { samples } = useConversationSamples();
  const app = useDock((s) => s.apps.find((a) => a.id === appId));
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // The bottom sheet is modal: focus moves in, Tab stays inside, and focus returns on close.
  useEffect(() => {
    if (variant !== "sheet") return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const onTab = (e: KeyboardEvent) => {
      const sheet = ref.current;
      if (e.key !== "Tab" || !sheet) return;
      const items = [...sheet.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const inside = sheet.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onTab);
    return () => {
      window.removeEventListener("keydown", onTab);
      if (opener?.isConnected) opener.focus();
    };
  }, [variant]);

  if (!app) return null;
  const version = samples?.DEMO_VERSIONS[app.id];
  const body =
    samples && app.id === samples.STOCK_APP_ID ? (
      <StockApp samples={samples} />
    ) : (
      <MiniAppPanelBody
        appId={app.id}
        fallback={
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
        }
      />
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
      <button type="button" className="btn-g" aria-label={t("close")} aria-keyshortcuts="Escape" title={t("close")} onClick={onClose}>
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
