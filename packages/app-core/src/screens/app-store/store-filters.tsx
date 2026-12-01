import { type KeyboardEvent, useRef } from "react";
import type { CatalogFilter } from "../../features/apps/catalog";
import { APP_CATEGORIES, STORE_TABS, type StoreTab } from "../../features/apps/types";
import { useT } from "../../runtime";
import { storeMessages } from "./messages";

export const TABPANEL_ID = "app-store-panel";
export const tabId = (tab: StoreTab) => `app-store-tab-${tab}`;

/** Discover / Official / Community / Installed with arrow-key roving focus. */
export function StoreTabs({ tab, installedCount, onChange }: { tab: StoreTab; installedCount: number; onChange: (tab: StoreTab) => void }) {
  const t = useT(storeMessages);
  const refs = useRef<Partial<Record<StoreTab, HTMLButtonElement | null>>>({});
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const index = STORE_TABS.indexOf(tab);
    const next =
      e.key === "ArrowRight"
        ? STORE_TABS[(index + 1) % STORE_TABS.length]
        : e.key === "ArrowLeft"
          ? STORE_TABS[(index - 1 + STORE_TABS.length) % STORE_TABS.length]
          : e.key === "Home"
            ? STORE_TABS[0]
            : e.key === "End"
              ? STORE_TABS[STORE_TABS.length - 1]
              : undefined;
    if (!next) return;
    e.preventDefault();
    onChange(next);
    refs.current[next]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={t("tabsLabel")}
      className="row wrap"
      onKeyDown={onKeyDown}
      style={{ gap: 4, background: "var(--paper-2)", border: "1px solid var(--rule)", borderRadius: 12, padding: 4 }}
    >
      {STORE_TABS.map((id) => {
        const selected = id === tab;
        return (
          <button
            key={id}
            ref={(el) => {
              refs.current[id] = el;
            }}
            id={tabId(id)}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={TABPANEL_ID}
            tabIndex={selected ? 0 : -1}
            className={selected ? "btn btn-sm" : "btn-g btn-sm"}
            style={selected ? { border: 0, boxShadow: "var(--shadow-2)", fontWeight: 600 } : undefined}
            onClick={() => onChange(id)}
          >
            {t(`tab_${id}`)}
            {id === "installed" && ` ${installedCount}`}
          </button>
        );
      })}
    </div>
  );
}

export function CategoryChips({
  category,
  onChange,
}: {
  category: CatalogFilter["category"];
  onChange: (c: CatalogFilter["category"]) => void;
}) {
  const t = useT(storeMessages);
  return (
    <fieldset className="row wrap small" style={{ gap: 6, border: 0, margin: 0, padding: 0, minWidth: 0 }}>
      <legend className="sr">{t("categories")}</legend>
      {(["all", ...APP_CATEGORIES] as const).map((c) => (
        <button
          key={c}
          type="button"
          className={c === category ? "chip" : "chip chip-n"}
          aria-pressed={c === category}
          onClick={() => onChange(c)}
          style={{ border: 0 }}
        >
          {t(`cat_${c}`)}
        </button>
      ))}
    </fieldset>
  );
}
