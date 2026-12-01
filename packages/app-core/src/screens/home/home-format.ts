import type { Locale } from "@dewee/core";

export type DayPart = "morning" | "afternoon" | "evening";

/** Part of the day for the greeting: morning 05–11, afternoon 12–17, evening otherwise. */
export function dayPart(hour: number): DayPart {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  return "evening";
}

/** Minutes as "2 h 10 m" / "2 giờ 10 phút"; whole hours or minutes drop the other unit. */
export function formatDuration(totalMinutes: number, locale: Locale): string {
  const m = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  const [hu, mu] = locale === "vi" ? ["giờ", "phút"] : ["h", "m"];
  if (h === 0) return `${rest} ${mu}`;
  return rest === 0 ? `${h} ${hu}` : `${h} ${hu} ${rest} ${mu}`;
}
