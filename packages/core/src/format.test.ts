import { describe, expect, it } from "vitest";
import { formatDateTime, formatDayMonth, formatDayMonthYear, formatRelativeTime, formatVnd } from "./i18n";

const now = new Date(2026, 11, 2, 10, 0, 0);
const ago = (ms: number) => new Date(now.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("formatRelativeTime", () => {
  it("reads recent, future and invalid times as now", () => {
    expect(formatRelativeTime(ago(10_000), now, "en")).toBe("now");
    expect(formatRelativeTime(new Date(now.getTime() + HOUR), now, "en")).toBe("now");
    expect(formatRelativeTime(new Date(Number.NaN), now, "en")).toBe("now");
    expect(formatRelativeTime(ago(10_000), now, "vi")).toBe("bây giờ");
  });

  it("uses minutes, hours, days, months and years", () => {
    expect(formatRelativeTime(ago(5 * MIN), now, "en")).toBe("5 minutes ago");
    expect(formatRelativeTime(ago(3 * HOUR), now, "en")).toBe("3 hours ago");
    expect(formatRelativeTime(ago(2 * DAY), now, "en")).toBe("2 days ago");
    expect(formatRelativeTime(ago(65 * DAY), now, "en")).toBe("2 months ago");
    expect(formatRelativeTime(ago(800 * DAY), now, "en")).toBe("2 years ago");
  });

  it("keeps Vietnamese numeric so it reads mid-sentence", () => {
    expect(formatRelativeTime(ago(2 * DAY), now, "vi")).toBe("2 ngày trước");
    expect(formatRelativeTime(ago(5 * MIN), now, "vi")).toBe("5 phút trước");
  });
});

describe("calendar and money formatters", () => {
  it("formats dd/mm and dd/mm/yyyy the same in both languages", () => {
    expect(formatDayMonth(new Date(2026, 10, 5))).toBe("05/11");
    expect(formatDayMonthYear(new Date(2026, 10, 25))).toBe("25/11/2026");
  });
  it("formats VND with Vietnamese grouping", () => {
    expect(formatVnd(142500000)).toBe("142.500.000 ₫");
  });
});

describe("formatDateTime", () => {
  // 16 Dec 2026, 09:00 local time.
  const today = new Date(2026, 11, 16, 9, 0);
  const at = (y: number, m: number, d: number) => new Date(y, m, d, 2, 8);

  it("shows the time alone for a moment later today", () => {
    expect(formatDateTime(new Date(2026, 11, 16, 23, 30), "en", today)).toBe("23:30");
    expect(formatDateTime(new Date(2026, 11, 16, 23, 30), "vi", today)).toBe("23:30");
  });

  it("adds the day and month for tomorrow and 14 days out", () => {
    expect(formatDateTime(at(2026, 11, 17), "en", today)).toBe("17 Dec, 02:08");
    expect(formatDateTime(at(2026, 11, 17), "vi", today)).toBe("02:08, 17 thg 12");
    expect(formatDateTime(at(2026, 11, 30), "en", today)).toBe("30 Dec, 02:08");
    expect(formatDateTime(at(2026, 11, 30), "vi", today)).toBe("02:08, 30 thg 12");
  });

  it("adds the year when it is not the current year", () => {
    expect(formatDateTime(at(2027, 0, 5), "en", today)).toBe("5 Jan 2027, 02:08");
    expect(formatDateTime(at(2027, 0, 5), "vi", today)).toBe("02:08, 5 thg 1, 2027");
  });

  it("dates a past day too, so it never reads as later today", () => {
    expect(formatDateTime(at(2026, 11, 15), "en", today)).toBe("15 Dec, 02:08");
    expect(formatDateTime(at(2026, 11, 15), "vi", today)).toBe("02:08, 15 thg 12");
  });
});
