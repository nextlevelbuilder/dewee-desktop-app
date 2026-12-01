import { describe, expect, it } from "vitest";
import { countInstalled, DEFAULT_FILTER, filterCatalog, foldText, readFilter, writeFilter } from "./catalog";
import type { CatalogEntry } from "./types";

const entry = (over: Partial<CatalogEntry> & Pick<CatalogEntry, "id" | "name">): CatalogEntry => ({
  mono: over.name.slice(0, 3).toUpperCase(),
  trust: "official",
  category: "sales",
  publisher: "dewee",
  summary: { en: "", vi: "" },
  version: "1.0.0",
  installed: false,
  ...over,
});

const CATALOG: CatalogEntry[] = [
  entry({ id: "don-hang", name: "Đơn hàng", installed: true, summary: { en: "Orders in one panel", vi: "Đơn hàng trong một bảng" } }),
  entry({ id: "lich", name: "Lịch", category: "widgets", installed: true, summary: { en: "Team calendar", vi: "Lịch nhóm" } }),
  entry({ id: "kho", name: "Kho hàng", category: "warehouse", summary: { en: "Stock by warehouse", vi: "Tồn kho theo kho" } }),
  entry({ id: "wiki", name: "AgentWiki", trust: "community", category: "dev-tools", publisher: "nextlevelbuilder" }),
  entry({ id: "brain", name: "AgentBrain", trust: "community", category: "dev-tools", installed: true }),
  entry({ id: "sheets", name: "Sheets viewer", trust: "mcp", category: "widgets", mcpServer: { name: "sheets-mcp", version: "2.3" } }),
];

const ids = (list: CatalogEntry[]) => list.map((e) => e.id);

describe("foldText", () => {
  it("folds case, Vietnamese diacritics and đ", () => {
    expect(foldText("  Đơn   HÀNG ")).toBe("don hang");
    expect(foldText("Lịch")).toBe("lich");
  });
});

describe("filterCatalog", () => {
  it("shows every entry on Discover in catalog order", () => {
    expect(ids(filterCatalog(CATALOG, DEFAULT_FILTER, "en"))).toEqual(["don-hang", "lich", "kho", "wiki", "brain", "sheets"]);
  });

  it("splits tabs by trust tier and install state", () => {
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, tab: "official" }, "en"))).toEqual(["don-hang", "lich", "kho"]);
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, tab: "community" }, "en"))).toEqual(["wiki", "brain"]);
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, tab: "installed" }, "en"))).toEqual(["don-hang", "lich", "brain"]);
  });

  it("keeps MCP App entries out of the Official and Community tabs", () => {
    expect(filterCatalog(CATALOG, { ...DEFAULT_FILTER, tab: "official" }, "en").some((e) => e.trust === "mcp")).toBe(false);
    expect(filterCatalog(CATALOG, { ...DEFAULT_FILTER, tab: "community" }, "en").some((e) => e.trust === "mcp")).toBe(false);
  });

  it("filters by category combined with the tab", () => {
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, category: "widgets" }, "en"))).toEqual(["lich", "sheets"]);
    expect(ids(filterCatalog(CATALOG, { tab: "installed", category: "widgets", query: "" }, "en"))).toEqual(["lich"]);
  });

  it("searches without diacritics and across name, summary, publisher and MCP server", () => {
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "don hang" }, "en"))).toEqual(["don-hang"]);
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "WAREHOUSE" }, "en"))).toEqual(["kho"]);
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "nextlevel" }, "en"))).toEqual(["wiki"]);
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "sheets-mcp" }, "en"))).toEqual(["sheets"]);
  });

  it("matches the summary in the current language only", () => {
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "ton kho" }, "vi"))).toEqual(["kho"]);
    expect(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "ton kho" }, "en")).toEqual([]);
  });

  it("requires every search term to match", () => {
    expect(ids(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "team calendar" }, "en"))).toEqual(["lich"]);
    expect(filterCatalog(CATALOG, { ...DEFAULT_FILTER, query: "team orders" }, "en")).toEqual([]);
  });

  it("returns an empty list when nothing matches", () => {
    expect(filterCatalog(CATALOG, { tab: "community", category: "sales", query: "" }, "en")).toEqual([]);
    expect(filterCatalog([], DEFAULT_FILTER, "en")).toEqual([]);
  });
});

describe("countInstalled", () => {
  it("counts installed entries of every trust tier", () => {
    expect(countInstalled(CATALOG)).toBe(3);
  });
});

describe("readFilter / writeFilter", () => {
  it("reads valid values from the URL", () => {
    expect(readFilter(new URLSearchParams("tab=community&cat=dev-tools&q=wiki"))).toEqual({
      tab: "community",
      category: "dev-tools",
      query: "wiki",
    });
  });

  it("falls back to defaults for unknown or missing values", () => {
    expect(readFilter(new URLSearchParams("tab=admin&cat=../../etc"))).toEqual(DEFAULT_FILTER);
    expect(readFilter(new URLSearchParams(""))).toEqual(DEFAULT_FILTER);
  });

  it("caps an oversized query", () => {
    expect(readFilter(new URLSearchParams({ q: "x".repeat(500) })).query).toHaveLength(120);
  });

  it("omits defaults and round-trips", () => {
    expect(writeFilter(DEFAULT_FILTER).toString()).toBe("");
    const filter = { tab: "installed", category: "widgets", query: "lịch" } as const;
    expect(readFilter(writeFilter(filter))).toEqual(filter);
  });
});
