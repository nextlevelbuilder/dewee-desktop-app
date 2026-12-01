import type { Locale } from "@dewee/core";
import { APP_CATEGORIES, type AppCategory, type CatalogEntry, STORE_TABS, type StoreTab } from "./types";

export interface CatalogFilter {
  tab: StoreTab;
  category: AppCategory | "all";
  query: string;
}

export const DEFAULT_FILTER: CatalogFilter = { tab: "discover", category: "all", query: "" };

/** Longest query we keep from a URL; anything longer is cut, never rejected. */
const MAX_QUERY = 120;

/**
 * Fold case and Vietnamese diacritics so "lich" finds "Lịch" and "don hang" finds "Đơn hàng".
 */
export function foldText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function inTab(entry: CatalogEntry, tab: StoreTab): boolean {
  switch (tab) {
    case "discover":
      return true;
    case "official":
      return entry.trust === "official";
    case "community":
      return entry.trust === "community";
    case "installed":
      return entry.installed;
  }
}

function matchesQuery(entry: CatalogEntry, terms: string[], locale: Locale): boolean {
  if (terms.length === 0) return true;
  const haystack = foldText([entry.name, entry.publisher, entry.summary[locale], entry.mcpServer?.name ?? ""].join(" "));
  return terms.every((term) => haystack.includes(term));
}

/** Entries visible for a tab, category and free-text search, in catalog order. */
export function filterCatalog(entries: readonly CatalogEntry[], filter: CatalogFilter, locale: Locale): CatalogEntry[] {
  const folded = foldText(filter.query);
  const terms = folded ? folded.split(" ") : [];
  return entries.filter(
    (e) => inTab(e, filter.tab) && (filter.category === "all" || e.category === filter.category) && matchesQuery(e, terms, locale),
  );
}

export function countInstalled(entries: readonly CatalogEntry[]): number {
  return entries.reduce((n, e) => (e.installed ? n + 1 : n), 0);
}

function isTab(value: string | null): value is StoreTab {
  return value !== null && (STORE_TABS as readonly string[]).includes(value);
}

function isCategory(value: string | null): value is AppCategory {
  return value !== null && (APP_CATEGORIES as readonly string[]).includes(value);
}

/** Read the store filter from the URL. Unknown values fall back to defaults instead of failing. */
export function readFilter(params: URLSearchParams): CatalogFilter {
  const tab = params.get("tab");
  const cat = params.get("cat");
  return {
    tab: isTab(tab) ? tab : DEFAULT_FILTER.tab,
    category: isCategory(cat) ? cat : "all",
    query: (params.get("q") ?? "").slice(0, MAX_QUERY),
  };
}

/** Write the filter back to the URL, omitting defaults so links stay short. */
export function writeFilter(filter: CatalogFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.tab !== DEFAULT_FILTER.tab) params.set("tab", filter.tab);
  if (filter.category !== "all") params.set("cat", filter.category);
  const q = filter.query.slice(0, MAX_QUERY);
  if (q.trim()) params.set("q", q);
  return params;
}
