import type { Locale } from "./preferences";

/**
 * Message catalogs are colocated with each feature (one file per screen), so
 * parallel work never edits a shared catalog. English is the source of truth;
 * Vietnamese must define every key (enforced by the type).
 */
export type Catalog<K extends string> = { en: Record<K, string>; vi: Record<K, string> };

export function defineMessages<K extends string>(catalog: Catalog<K>): Catalog<K> {
  return catalog;
}

export type Vars = Record<string, string | number>;

export function format(template: string, vars?: Vars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}

export function translate<K extends string>(catalog: Catalog<K>, locale: Locale, key: K, vars?: Vars): string {
  return format(catalog[locale][key] ?? catalog.en[key] ?? key, vars);
}

const dateFmt = new Map<string, Intl.DateTimeFormat>();
export function formatTime(date: Date, locale: Locale): string {
  const k = `t-${locale}`;
  if (!dateFmt.has(k)) dateFmt.set(k, new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { hour: "2-digit", minute: "2-digit" }));
  return dateFmt.get(k)!.format(date);
}

export function formatDate(date: Date, locale: Locale): string {
  const k = `d-${locale}`;
  if (!dateFmt.has(k))
    dateFmt.set(k, new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { weekday: "long", day: "numeric", month: "long" }));
  return dateFmt.get(k)!.format(date);
}

export function formatNumber(n: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === "vi" ? "vi-VN" : "en-US").format(n);
}

/** VND always uses Vietnamese grouping (142.500.000 ₫), whatever the UI language. */
export function formatVnd(n: number): string {
  return `${formatNumber(n, "vi")} ₫`;
}
