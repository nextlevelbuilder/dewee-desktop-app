import { formatNumber } from "@dewee/core";
import { ariaKeyShortcut, Chip, formatShortcut, Icon, StateNotice } from "@dewee/ui";
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useLocale, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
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

/** Another modal (a shared dialog, the command palette) is open, other than `self`. */
function otherModalOpen(self: Element | null): boolean {
  for (const modal of document.querySelectorAll('[aria-modal="true"]')) if (modal !== self) return true;
  return false;
}

/** A text field that already holds something; Escape there must not throw the panel away. */
function holdsText(target: EventTarget | null): boolean {
  return (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value !== "";
}

// A tap does not focus a button in every browser (Safari on iOS), so the focused element
// cannot always say which control opened the panel. The control being pressed can, but
// only while its own click is handled, and only if that click opens the panel
// (`markPanelOpener`): a press that opens nothing is never remembered.
let pressed: HTMLElement | null = null;
let claimed: { appId: string; control: WeakRef<HTMLElement> } | null = null;

if (typeof document !== "undefined") {
  document.addEventListener(
    "click",
    (e) => {
      const control = e.target instanceof Element ? e.target.closest<HTMLElement>("button, a[href], [role='menuitem']") : null;
      pressed = control;
      // Any later click supersedes an opening the panel never took.
      claimed = null;
      // After every handler of this click has run.
      setTimeout(() => {
        if (pressed === control) pressed = null;
      }, 0);
    },
    true,
  );
}

/**
 * Call from the click handler that opens `appId`'s panel: the control being pressed is
 * where focus returns when the panel closes. Opening from a shortcut or from code calls
 * nothing, and the panel then uses the focused element.
 */
export function markPanelOpener(appId: string): void {
  claimed = pressed ? { appId, control: new WeakRef(pressed) } : null;
}

/** The control that opened `appId`'s panel, if a click claimed it; used once. */
function takeClaimedOpener(appId: string): HTMLElement | null {
  const claim = claimed;
  if (!claim || claim.appId !== appId) return null;
  claimed = null;
  const control = claim.control.deref();
  return control?.isConnected ? control : null;
}

/** The control that opened the panel: the claimed press, else the focused element. */
function currentOpener(appId: string): HTMLElement | null {
  const control = takeClaimedOpener(appId);
  if (control) return control;
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

/**
 * Where focus goes when the panel closes while it held focus: the control that opened it
 * if it is still on screen. Otherwise the side panel tries this app's dock entry, then the
 * room's composer. The bottom sheet (narrow screens) goes to the room header instead: on a
 * touch device, focusing the composer would raise the on-screen keyboard.
 */
function focusAfterClose(opener: HTMLElement | null, panel: Element | null, appId: string, variant: "panel" | "sheet") {
  const candidates =
    variant === "sheet"
      ? [opener, document.querySelector<HTMLElement>(".cv-room .cv-head h1")]
      : [
          opener,
          document.querySelector<HTMLElement>(`nav.dock a[href*="app=${CSS.escape(appId)}"]`),
          document.querySelector<HTMLElement>(".cv-room .cv-main textarea"),
        ];
  for (const el of candidates) {
    if (el?.isConnected && !panel?.contains(el)) {
      el.focus();
      if (document.activeElement === el) return;
    }
  }
}

/**
 * Mini-app host for a room: a 340px side panel on wide windows, a bottom sheet on narrow
 * ones. Only the labelled demo stock app and sandboxed catalog sample views render content.
 *
 * Escape closes the panel only from inside it (header, controls, sheet), never from the
 * composer, the command palette or a dialog above it, and not while an IME is composing
 * or a field inside holds text. Closing returns focus to a stable control.
 */
export function MiniAppPanel({ appId, onClose, variant = "panel" }: { appId: string; onClose(): void; variant?: "panel" | "sheet" }) {
  const t = useT(panelMessages);
  const closeLabel = t("close", { key: formatShortcut("Esc") });
  const { samples } = useConversationSamples();
  const app = useDock((s) => s.apps.find((a) => a.id === appId));
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const latestId = useRef(appId);
  latestId.current = appId;
  const latestVariant = useRef(variant);
  latestVariant.current = variant;

  // Captured before the sheet moves focus in. A layout effect, so on close the panel is
  // still attached and we can tell whether it held focus.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    opener.current = currentOpener(latestId.current);
    return () => {
      const panel = ref.current;
      const active = document.activeElement;
      const lost = !active || active === document.body || !!panel?.contains(active) || !!active.closest(".cv-sheet-scrim");
      if (lost) focusAfterClose(opener.current, panel, latestId.current, latestVariant.current);
    };
  }, []);
  // Another app opened into the same panel: the control that opened it takes over.
  useLayoutEffect(() => {
    const control = takeClaimedOpener(appId);
    if (control) opener.current = control;
  }, [appId]);

  // The bottom sheet is modal: focus moves in and Tab stays inside, unless a dialog is
  // open above it, which then owns the keyboard.
  useEffect(() => {
    if (variant !== "sheet") return;
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const onTab = (e: KeyboardEvent) => {
      const sheet = ref.current;
      if (e.key !== "Tab" || !sheet || otherModalOpen(sheet)) return;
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
    return () => window.removeEventListener("keydown", onTab);
  }, [variant]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e.nativeEvent)) return;
    // React bubbles portalled dialogs through the panel; those own their Escape.
    if (otherModalOpen(ref.current) || holdsText(e.target)) return;
    e.preventDefault();
    onClose();
  };
  const closeButton = (
    <button
      ref={closeRef}
      type="button"
      className="btn-g"
      aria-label={closeLabel}
      aria-keyshortcuts={ariaKeyShortcut("Esc")}
      title={closeLabel}
      onClick={onClose}
    >
      <Icon name="close" size={16} />
    </button>
  );

  let label: string;
  let head: ReactNode;
  let body: ReactNode;
  if (!app) {
    label = t("missingTitle");
    head = (
      <div className="apphead">
        <b className="s13 grow">{label}</b>
        {closeButton}
      </div>
    );
    body = (
      <div style={{ padding: 12 }}>
        <StateNotice
          title={label}
          body={t("missingBody")}
          action={
            <Link className="btn btn-sm" to="/apps">
              {t("browseApps")}
            </Link>
          }
        />
      </div>
    );
  } else {
    label = app.name;
    const version = samples?.DEMO_VERSIONS[app.id];
    body =
      samples && app.id === samples.STOCK_APP_ID ? (
        <StockApp samples={samples} />
      ) : (
        <MiniAppPanelBody
          appId={app.id}
          name={app.name}
          onReopen={() => closeRef.current?.focus()}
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
    head = (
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
        {closeButton}
      </div>
    );
  }

  if (variant === "sheet") {
    return (
      <>
        <button type="button" className="cv-sheet-scrim" aria-label={closeLabel} tabIndex={-1} onClick={onClose} />
        <section ref={ref} className="cv-sheet" role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown}>
          {head}
          {body}
        </section>
      </>
    );
  }
  return (
    <aside ref={ref} className="apppanel" aria-label={label} onKeyDown={onKeyDown}>
      {head}
      {body}
    </aside>
  );
}
