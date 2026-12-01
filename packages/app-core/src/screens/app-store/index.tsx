import { Button, DemoBadge, Eyebrow, mascotUrl, StateNotice } from "@dewee/ui";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { type CatalogFilter, countInstalled, filterCatalog, readFilter, writeFilter } from "../../features/apps/catalog";
import { AppsDataGate, PAGE_STYLE, PageHeader, useLocalized } from "../../features/apps/components";
import { appsMessages } from "../../features/apps/messages";
import type { AppsData } from "../../features/apps/types";
import { useLocale, useRuntime, useT } from "../../runtime";
import { storeMessages } from "./messages";
import { StoreCard } from "./store-card";
import { CategoryChips, StoreTabs, TABPANEL_ID, tabId } from "./store-filters";

function Featured({ data, filter }: { data: AppsData; filter: CatalogFilter }) {
  const t = useT(storeMessages);
  const pick = useLocalized();
  const app = data.catalog.find((e) => e.id === data.featuredId);
  const visible =
    app &&
    !filter.query.trim() &&
    (filter.tab === "discover" || filter.tab === app.trust) &&
    (filter.category === "all" || filter.category === app.category);
  if (!visible) return null;
  return (
    <section className="card pad row wrap drum-corner" style={{ gap: 18, background: "var(--paper-2)" }} aria-labelledby="featured-app">
      <img className="mascot" src={mascotUrl} alt="" aria-hidden="true" style={{ width: 96 }} />
      <div className="grow" style={{ minWidth: 220 }}>
        <Eyebrow>{t("featured")}</Eyebrow>
        <h2 className="h2" id="featured-app" style={{ margin: 0 }}>
          {app.name}
        </h2>
        <div className="sub s13">{pick(app.summary)}</div>
      </div>
      <Link className="btn-p" to={`/apps/${app.id}`}>
        {t("seeDetails")}
      </Link>
    </section>
  );
}

function PrivateCatalogNotice() {
  const t = useT(storeMessages);
  const ta = useT(appsMessages);
  return (
    <div className="card pad col" role="note" style={{ gap: 6, borderStyle: "dashed" }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <b>{t("privateCatalogTitle")}</b>
        <DemoBadge label={ta("demo")} title={ta("demoTitle")} />
      </div>
      <div className="s13 sub">{t("privateCatalogBody")}</div>
    </div>
  );
}

function Catalog({ data }: { data: AppsData }) {
  const t = useT(storeMessages);
  const locale = useLocale();
  const [params, setParams] = useSearchParams();
  const filter = useMemo(() => readFilter(params), [params]);
  const results = useMemo(() => filterCatalog(data.catalog, filter, locale), [data.catalog, filter, locale]);
  const update = (next: Partial<CatalogFilter>) => setParams(writeFilter({ ...filter, ...next }), { replace: true });
  const filtered = filter.query.trim() !== "" || filter.category !== "all";
  const emptyInstalled = filter.tab === "installed" && !filtered;

  return (
    <>
      <div className="row wrap" style={{ gap: 12 }}>
        <StoreTabs tab={filter.tab} installedCount={countInstalled(data.catalog)} onChange={(tab) => update({ tab })} />
        <input
          type="search"
          aria-label={t("search")}
          className="input"
          placeholder={t("search")}
          value={filter.query}
          maxLength={120}
          onChange={(e) => update({ query: e.target.value })}
          style={{ maxWidth: 320, marginLeft: "auto", minWidth: 0, flex: "1 1 200px" }}
        />
      </div>
      <CategoryChips category={filter.category} onChange={(category) => update({ category })} />
      <div id={TABPANEL_ID} role="tabpanel" aria-labelledby={tabId(filter.tab)} className="col" style={{ gap: 18 }}>
        {filter.tab === "community" && <PrivateCatalogNotice />}
        <Featured data={data} filter={filter} />
        <div className="sr" role="status" aria-live="polite">
          {t("results", { count: results.length })}
        </div>
        {results.length === 0 ? (
          <StateNotice
            title={emptyInstalled ? t("emptyInstalledTitle") : t("emptyTitle")}
            body={emptyInstalled ? t("emptyInstalledBody") : t("emptyBody")}
            action={filtered ? <Button onClick={() => update({ query: "", category: "all" })}>{t("clearFilters")}</Button> : undefined}
          />
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(260px, 100%), 1fr))", gap: 14 }}>
            {results.map((entry) => (
              <StoreCard key={entry.id} entry={entry} />
            ))}
          </div>
        )}
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        {t("footnote")}
      </p>
    </>
  );
}

export default function AppStoreScreen() {
  const t = useT(storeMessages);
  const { demo } = useRuntime();
  return (
    <main className="main" style={PAGE_STYLE}>
      <span className="drum-face" aria-hidden="true" style={{ width: 640, right: -240, top: -280 }} />
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("title")}
        emphasis={t("titleEm")}
        demo={demo}
        actions={
          <Link className="btn" to="/apps/sdk">
            {t("build")}
          </Link>
        }
      />
      <AppsDataGate feature="apps">{(data) => <Catalog data={data} />}</AppsDataGate>
    </main>
  );
}
