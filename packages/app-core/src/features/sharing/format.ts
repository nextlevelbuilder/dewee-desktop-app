import type { Locale } from "@dewee/core";

const tag = (locale: Locale) => (locale === "vi" ? "vi-VN" : "en-GB");

/** "2 hours ago" / "2 giờ trước". Future or invalid dates read as "now". */
export function formatRelative(date: Date, now: Date, locale: Locale): string {
  // "always" keeps mid-sentence output lowercase ("2 ngày trước", not "Hôm kia").
  const rtf = new Intl.RelativeTimeFormat(tag(locale), { numeric: "always" });
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds > -45) return new Intl.RelativeTimeFormat(tag(locale), { numeric: "auto" }).format(0, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes > -60) return rtf.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours > -24) return rtf.format(hours, "hour");
  return rtf.format(Math.round(hours / 24), "day");
}

/**
 * Short calendar day "dd/mm", the usual form in both Vietnamese and en-GB.
 * Built explicitly because ICU renders vi-VN day+month as "25-11".
 */
export function formatDayMonth(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getDate())}/${two(date.getMonth() + 1)}`;
}
