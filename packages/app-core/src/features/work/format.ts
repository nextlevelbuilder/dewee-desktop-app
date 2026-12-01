import { formatDate, formatTime, type Locale } from "@dewee/core";

/** Time for today, the date otherwise, so older items never read as "this morning". */
export function formatWhen(date: Date, locale: Locale, now: Date = new Date()): string {
  return date.toDateString() === now.toDateString() ? formatTime(date, locale) : formatDate(date, locale);
}
