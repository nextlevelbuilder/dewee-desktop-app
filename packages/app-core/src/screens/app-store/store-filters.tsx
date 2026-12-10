import { Segmented } from "@dewee/ui";
import type { CatalogFilter } from "../../features/apps/catalog";
import { APP_CATEGORIES, STORE_TABS, type StoreTab } from "../../features/apps/types";
import { useT } from "../../runtime";
import { storeMessages } from "./messages";

export const TABPANEL_ID = "app-store-panel";
export const tabId = (tab: StoreTab) => `app-store-tab-${tab}`;

/** Discover / Official / Community / Installed with arrow-key roving focus. */
export function StoreTabs({ tab, installedCount, onChange }: { tab: StoreTab; installedCount: number; onChange: (tab: StoreTab) => void }) {
  const t = useT(storeMessages);
  return (
    <Segmented<StoreTab>
      kind="tabs"
      label={t("tabsLabel")}
      value={tab}
      onChange={onChange}
      tabId={tabId}
      controls={TABPANEL_ID}
      options={STORE_TABS.map((id) => ({ value: id, label: id === "installed" ? `${t(`tab_${id}`)} ${installedCount}` : t(`tab_${id}`) }))}
    />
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
