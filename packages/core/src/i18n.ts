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

const tag = (locale: Locale) => (locale === "vi" ? "vi-VN" : "en-GB");

/**
 * A moment such as an expiry: the time alone when it falls on today, otherwise the day and month
 * with the time, and the year too when it is not the current year, so a date days away never
 * reads as tonight. "30 Dec, 02:08" / "02:08, 30 thg 12".
 */
export function formatDateTime(date: Date, locale: Locale, now: Date = new Date()): string {
  const time = formatTime(date, locale);
  if (date.toDateString() === now.toDateString()) return time;
  const withYear = date.getFullYear() !== now.getFullYear();
  const k = `dt-${withYear ? "y" : ""}-${locale}`;
  if (!dateFmt.has(k))
    dateFmt.set(
      k,
      new Intl.DateTimeFormat(
        tag(locale),
        withYear ? { day: "numeric", month: "short", year: "numeric" } : { day: "numeric", month: "short" },
      ),
    );
  const day = dateFmt.get(k)!.format(date);
  return locale === "vi" ? `${time}, ${day}` : `${day}, ${time}`;
}

/**
 * Past time relative to `now`: "2 hours ago" / "2 giờ trước". Anything under 45 seconds,
 * in the future or invalid reads as "now" / "bây giờ". Numeric wording keeps the result
 * usable mid-sentence ("2 ngày trước", never "Hôm kia").
 */
export function formatRelativeTime(date: Date, now: Date, locale: Locale): string {
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds > -45) return new Intl.RelativeTimeFormat(tag(locale), { numeric: "auto" }).format(0, "second");
  const rtf = new Intl.RelativeTimeFormat(tag(locale), { numeric: "always" });
  const minutes = Math.round(seconds / 60);
  if (minutes > -60) return rtf.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours > -24) return rtf.format(hours, "hour");
  const days = Math.round(hours / 24);
  if (days > -30) return rtf.format(days, "day");
  const months = Math.round(days / 30);
  if (months > -12) return rtf.format(months, "month");
  return rtf.format(Math.round(days / 365), "year");
}

const two = (n: number) => String(n).padStart(2, "0");

/** Calendar day "dd/mm" in both languages (ICU would print vi-VN day and month as "25-11"). */
export function formatDayMonth(date: Date): string {
  return `${two(date.getDate())}/${two(date.getMonth() + 1)}`;
}

/** Full date "dd/mm/yyyy" in both languages. */
export function formatDayMonthYear(date: Date): string {
  return `${formatDayMonth(date)}/${date.getFullYear()}`;
}

export function formatNumber(n: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === "vi" ? "vi-VN" : "en-US").format(n);
}

/** VND always uses Vietnamese grouping (142.500.000 ₫), whatever the UI language. */
export function formatVnd(n: number): string {
  return `${formatNumber(n, "vi")} ₫`;
}
